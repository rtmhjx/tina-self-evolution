export {
  CHANNEL_REPLY_ACTIONS,
  OUTWARD_REPLY_TOOLS,
  classifyReplyReceipt,
  collapseSystemEntries,
  excerptText,
  extractOutwardReplyFromCall,
  formatHandoffEntry,
  formatHandoffLine,
  isAutomationNoise,
  isRuntimeBoilerplate,
  isCompanionTouchOnlyLine,
  isPollutedAssistantRecord,
  textOf,
} from './handoff-format.mjs';

export {
  SelfMemPersona,
  createSelfMemBot,
  selfMemContextConfigGroup,
} from './persona.mjs';

import { createSelfMemBot } from './persona.mjs';

export default createSelfMemBot();
