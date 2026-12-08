import Groq from 'groq-sdk'
import { config } from '@config/index'
import { logger } from '@utils/logger'
import { QueryIntent, getSystemPrompt } from './ollama.llm'
import { maxTokensForIntent } from './token-limits'
import {
  buildDelimitedUserMessage,
  sanitizeHistoryContent,
  validateLlmOutput,
} from './prompt-guard'

const groq = new Groq({ apiKey: config.groqApiKey })

/**
 * gpt-oss models "think" before answering, and those reasoning tokens count
 * against max_tokens. With default effort they can use the whole budget, so
 * the answer comes back empty or cut off. Keep reasoning short and leave room.
 */
const isReasoningModel = /gpt-oss/i.test(config.groqLlmModel)
const REASONING_HEADROOM = 512

function completionOptions(intent: QueryIntent) {
  return isReasoningModel
    ? { max_tokens: maxTokensForIntent(intent) + REASONING_HEADROOM, reasoning_effort: 'low' as const }
    : { max_tokens: maxTokensForIntent(intent) }
}

export async function generateAnswerGroq(
  question: string,
  context:  string,
  intent:   QueryIntent
): Promise<string> {
  const systemPrompt = getSystemPrompt(intent)
  const userMessage  = buildDelimitedUserMessage(question, context)

  logger.debug({ intent }, 'Calling Groq LLM')

  const res = await groq.chat.completions.create({
    model:       config.groqLlmModel,
    ...completionOptions(intent),
    temperature: 0.1,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user',   content: userMessage  },
    ],
  })

  const choice = res.choices[0]
  if (choice?.finish_reason === 'length') {
    logger.warn({ intent, model: config.groqLlmModel }, 'Groq answer hit max_tokens — may be truncated')
  }
  return validateLlmOutput(choice?.message?.content || '')
}

export async function* generateStreamGroq(
  question: string,
  context:  string,
  intent:   QueryIntent,
  history:  Array<{ role: string; content: string }> = []
): AsyncGenerator<string> {
  const systemPrompt = getSystemPrompt(intent)
  const userMessage  = buildDelimitedUserMessage(question, context)

  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...history.slice(-4).map(h => ({
      role:    h.role as 'user' | 'assistant',
      content: sanitizeHistoryContent(h.content),
    })),
    { role: 'user' as const, content: userMessage },
  ]

  logger.debug({ intent }, 'Starting Groq stream')

  const stream = await groq.chat.completions.create({
    model:       config.groqLlmModel,
    ...completionOptions(intent),
    temperature: 0.1,
    stream:      true,
    messages,
  })

  let produced = 0
  let finishReason: string | null = null
  for await (const chunk of stream) {
    const choice = chunk.choices[0]
    if (choice?.finish_reason) finishReason = choice.finish_reason
    const token = choice?.delta?.content
    if (token) { produced += token.length; yield token }
  }
  if (finishReason === 'length' || produced === 0) {
    logger.warn({ intent, model: config.groqLlmModel, finishReason, answerChars: produced },
      produced === 0 ? 'Groq stream produced no answer text' : 'Groq answer hit max_tokens — may be truncated')
  }
}
