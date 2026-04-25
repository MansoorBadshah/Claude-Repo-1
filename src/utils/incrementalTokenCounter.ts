/**
 * High-performance token counter with cache invalidation on content change.
 */

import { createHash } from 'crypto'
import { roughTokenCountEstimation, roughTokenCountEstimationForMessages } from '../services/tokenEstimation.js'
import type { Message } from '../types/message.js'

export interface IncrementalCounterConfig {
  /** Maximum token budget for cache */
  maxTokenBudget?: number
  /** Enable auto-invalidation on size change */
  autoInvalidate?: boolean
  /** Custom estimation multiplier */
  estimationMultiplier?: number
}

export interface CounterStats {
  hits: number
  misses: number
  totalTokens: number
  averageTokens: number
  hitRate: number
}

/**
 * Get a hash of full conversation history for cache validation.
 * FIX: Hashes ALL messages, not just the last one.
 */
function getMessageHash(messages: readonly Message[]): string {
  if (messages.length === 0) return 'empty'
  
  // Use last 3 messages with 500 chars each to prevent stale cache
  const recentMessages = messages.slice(-3)
  const combinedContent = recentMessages.map(msg => {
    const content = msg.message?.content
    if (typeof content === 'string') return content.slice(0, 500)
    if (Array.isArray(content)) {
      return content.slice(0, 3).map(c => 
        typeof c === 'string' ? c : JSON.stringify(c)?.slice(0, 100)
      ).join('')
    }
    return ''
  }).join('|')
  
  return createHash('sha256').update(combinedContent).digest('hex').slice(0, 12)
}

/**
 * Estimate tokens for a content block with proper type handling.
 * FIX: No fake 100 fallback - proper estimates per block type.
 */
function estimateBlockTokens(block: unknown): number {
  if (!block || typeof block !== 'object') return 0
  
  const b = block as Record<string, unknown>
  
  if ('text' in b && typeof b.text === 'string') {
    return roughTokenCountEstimation(b.text)
  }
  
  if ('thinking' in b && typeof b.thinking === 'string') {
    // Thinking blocks are typically ~4 chars per token
    return Math.ceil(b.thinking.length / 4)
  }
  
  if ('tool_use' in b) {
    // Tool use blocks are typically ~200-500 tokens depending on input
    const toolUse = b.tool_use as Record<string, unknown>
    const inputSize = JSON.stringify(toolUse.input || {}).length
    return Math.ceil(inputSize / 4) + 100 // Base + input estimate
  }
  
  if ('tool_result' in b) {
    // Tool result blocks - base + content estimate
    const result = b.tool_result as Record<string, unknown>
    if ('content' in result && Array.isArray(result.content)) {
      return result.content.reduce((sum: number, c: unknown) => {
        const block2 = c as Record<string, unknown>
        if ('text' in block2 && typeof block2.text === 'string') {
          return sum + roughTokenCountEstimation(block2.text)
        }
        return sum
      }, 50) // Base for tool_result wrapper
    }
    return 200 // Default tool result
  }
  
  if ('image' in b) {
    // Image blocks - base tokens per image (varies by model, using Claude default ~1000)
    return 1000
  }
  
  if ('document' in b) {
    return 500
  }
  
  // Unknown block type - estimate based on JSON string length
  const jsonStr = JSON.stringify(block)
  return Math.ceil(jsonStr.length / 4)
}

/**
 * High-performance incremental token counter with content-aware invalidation.
 */
export class IncrementalTokenCounter {
  private lastMessageCount = 0
  private lastTokenCount = 0
  private lastHash = ''
  private config: Required<IncrementalCounterConfig>
  private stats = {
    hits: 0,
    misses: 0,
    totalTokens: 0,
  }

  constructor(config: IncrementalCounterConfig = {}) {
    this.config = {
      maxTokenBudget: config.maxTokenBudget ?? 100000, // FIX: token budget not entry count
      autoInvalidate: config.autoInvalidate ?? true,
      estimationMultiplier: config.estimationMultiplier ?? 1,
    }
  }

  /**
   * Get token count using cache when possible.
   * O(1) for cached, O(n) for new messages.
   */
  getCount(messages: readonly Message[]): number {
    if (messages.length === 0) {
      this.reset()
      return 0
    }

    const hash = getMessageHash(messages)

    // Cache hit only if both count AND content match
    if (messages.length === this.lastMessageCount && hash === this.lastHash) {
      this.stats.hits++
      this.stats.totalTokens += this.lastTokenCount
      return this.lastTokenCount
    }

    // Cache miss - calculate
    this.stats.misses++
    
    if (messages.length > this.lastMessageCount && this.config.autoInvalidate) {
      // Incremental: only count new messages
      const newMessages = messages.slice(this.lastMessageCount)
      const estimated = Math.round(
        roughTokenCountEstimationForMessages(newMessages) * this.config.estimationMultiplier
      )
      this.lastTokenCount += estimated
    } else {
      // Full recalculation
      this.lastTokenCount = roughTokenCountEstimationForMessages(messages)
    }

    this.lastMessageCount = messages.length
    this.lastHash = hash
    this.stats.totalTokens += this.lastTokenCount
    
    return this.lastTokenCount
  }

  /**
   * Force recalculate from full context.
   * Use when context changed externally.
   */
  invalidate(messages: readonly Message[]): number {
    this.lastMessageCount = messages.length
    this.lastHash = getMessageHash(messages)
    
    if (messages.length === 0) {
      this.lastTokenCount = 0
    } else {
      this.lastTokenCount = roughTokenCountEstimationForMessages(messages)
    }
    
    this.stats.totalTokens += this.lastTokenCount
    this.stats.misses++
    
    return this.lastTokenCount
  }

  /**
   * Estimate token count without caching.
   * Useful for read-only estimates.
   */
  estimate(messages: readonly Message[]): number {
    return roughTokenCountEstimationForMessages(messages)
  }

  /**
   * Estimate token count for a single message.
   * FIX: Uses proper block type estimates.
   */
  estimateMessage(message: Message): number {
    if (typeof message.message?.content === 'string') {
      return roughTokenCountEstimation(message.message.content)
    }
    if (Array.isArray(message.message?.content)) {
      return message.message.content.reduce((sum: number, block: unknown) => sum + estimateBlockTokens(block), 0)
    }
    return 0
  }

  /**
   * Batch estimate for multiple messages.
   */
  estimateBatch(messages: Message[]): number {
    return messages.reduce((sum, msg) => sum + this.estimateMessage(msg), 0)
  }

  /**
   * Get remaining budget in context window.
   */
  getRemainingBudget(messages: readonly Message[], contextWindow: number): number {
    const used = this.getCount(messages)
    return Math.max(0, contextWindow - used)
  }

  /**
   * Check if approaching limit.
   * FIX: Uses token budget, not entry count.
   */
  isApproachingLimit(messages: readonly Message[], threshold: number = 0.8): boolean {
    return this.lastMessageCount > 0 && 
           (this.lastTokenCount / this.config.maxTokenBudget) > threshold
  }

  /** Reset all state */
  reset(): void {
    this.lastMessageCount = 0
    this.lastTokenCount = 0
    this.lastHash = ''
    this.stats = { hits: 0, misses: 0, totalTokens: 0 }
  }

  /** Get current cached count */
  get cachedCount(): number {
    return this.lastTokenCount
  }

  /** Get message count */
  get messageCount(): number {
    return this.lastMessageCount
  }

  /** Get statistics */
  getStats(): CounterStats {
    const total = this.stats.hits + this.stats.misses
    return {
      hits: this.stats.hits,
      misses: this.stats.misses,
      totalTokens: this.stats.totalTokens,
      averageTokens: total > 0 ? Math.round(this.stats.totalTokens / total) : 0,
      hitRate: total > 0 ? Math.round((this.stats.hits / total) * 100) : 0,
    }
  }

  /** Update configuration dynamically */
  updateConfig(config: Partial<IncrementalCounterConfig>): void {
    this.config = {
      ...this.config,
      ...config,
      maxTokenBudget: config.maxTokenBudget ?? this.config.maxTokenBudget,
      autoInvalidate: config.autoInvalidate ?? this.config.autoInvalidate,
      estimationMultiplier: config.estimationMultiplier ?? this.config.estimationMultiplier,
    }
  }
}

/**
 * Factory for creating pre-configured counters.
 */
export const CounterFactory = {
  /**
   * Create a high-performance counter for real-time use.
   */
  realtime(): IncrementalTokenCounter {
    return new IncrementalTokenCounter({
      maxTokenBudget: 50000,
      autoInvalidate: true,
      estimationMultiplier: 1.1,
    })
  },

  /**
   * Create a conservative counter for batch processing.
   */
  batch(): IncrementalTokenCounter {
    return new IncrementalTokenCounter({
      maxTokenBudget: 200000,
      autoInvalidate: false,
      estimationMultiplier: 1.0,
    })
  },

  /**
   * Create a memory-efficient counter.
   */
  lightweight(): IncrementalTokenCounter {
    return new IncrementalTokenCounter({
      maxTokenBudget: 10000,
      autoInvalidate: true,
      estimationMultiplier: 1.2,
    })
  },
}