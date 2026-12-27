import { logger } from 'matrix-js-sdk/lib/logger.js'

// Room and RTC helpers create child loggers that can print dynamic IDs.
// Suppress them during a test and keep only the normalized HTTP trace.
export function silenceSdkLogs() {
  const factory = logger.methodFactory
  logger.methodFactory = () => () => {}
  logger.rebuild()
  return () => {
    logger.methodFactory = factory
    logger.rebuild()
  }
}
