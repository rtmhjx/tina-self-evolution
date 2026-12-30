import { FAST_TARGET_SCHEMA } from './fast_target.mjs';

const driver = { type: 'string', enum: ['x11', 'win_http'], description: 'Assert the configured driver.' };
const display = { type: 'string', pattern: '^:\\d+(?:\\.\\d+)?$', description: 'X11 display override.' };
const windowTitle = { type: 'string', minLength: 1, description: 'Window title pattern. Omit for the configured target.' };
const crop = {
  anyOf: [
    { type: 'string', pattern: '^\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*$' },
    { type: 'array', items: { type: 'integer' }, minItems: 4, maxItems: 4 },
  ],
  description: 'Screen rectangle x1,y1,x2,y2.',
};

function tool(name, description, tag, properties, required) {
  return {
    name, description, tags: [tag],
    parameters: { type: 'object', additionalProperties: false, ...(required ? { required } : {}), properties },
  };
}

// The catalogue has no deployment or secrets. Instance defaults come from
// the same resolved settings used on a call, with no probe in tools().
export function toolSpecs(settings) {
  const withDefault = (field, value) => value === undefined ? field : { ...field, default: value };
  const target = { driver, windowTitle };
  const screen = settings?.driver === 'win_http' ? {} : { display };
  const action = {
    maxSteps: withDefault({ type: 'integer', minimum: 0, description: 'Vision steps. Zero runs until done, fail or cancellation.' }, settings?.maxSteps),
    dryRun: withDefault({ type: 'boolean', description: 'Plan without input. Vision may still receive frames. See cua_status for the active default.' }, settings?.dryRunDefault),
    saveDebugFrames: { type: 'boolean', default: settings?.saveDebugFramesDefault ?? false, description: 'Save annotated frames in debugDir.' },
    ...screen,
  };
  return [
    tool('cua_status', 'Inspect Fast CUA target, driver readiness, vision credentials and action defaults.', 'read',
      { ...screen, ...target }),
    tool('cua_act', 'Operate a target window. Vision sends frames to the configured endpoint. Check phase and dispatched for execution.', 'act', {
      goal: { type: 'string', minLength: 1, description: 'GUI goal.' },
      ...(!settings || settings.driver === 'win_http' ? { fastTarget: FAST_TARGET_SCHEMA } : {}),
      ...target,
      ...action,
      gridOverlay: { type: 'boolean', default: settings?.gridOverlayDefault ?? false, description: 'Show pixel rulers.' },
      gridStepPx: withDefault({ type: 'integer', minimum: 40, maximum: 400 }, settings?.gridStepPx),
      markLastAction: { type: 'boolean', default: settings?.markLastActionDefault ?? false, description: 'Mark the previous action.' },
      roi: crop,
      upscale: { type: 'boolean', default: false, description: 'Enlarge a cropped region.' },
      autoRoiZoom: { type: 'boolean', default: settings?.autoRoiZoomDefault ?? false, description: 'Zoom near a repeated click or unchanged frame without explicit roi.' },
    }, ['goal']),
    tool('cua_qq_send_sticker', 'Plan or send one authorized sticker in QQ via Vision.', 'act', {
      stickerHint: { type: 'string', minLength: 1, description: 'Sticker appearance or keywords.' },
      targetChat: { type: 'string', minLength: 1, description: 'Chat title. Omit for the open chat.' },
      ...action,
      maxSteps: withDefault(action.maxSteps, settings?.qqStickerMaxSteps),
    }, ['stickerHint']),
    tool('cua_locate_text', 'Find text by local OCR. Returns screen coordinates.', 'read', {
      query: { type: 'string', minLength: 1, description: 'Case-insensitive substring.' },
      crop, ...target,
      scale: { type: 'number', minimum: 1, maximum: 3, default: 2 },
      maxMatches: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
    }, ['query']),
    tool('cua_observe_change', 'Compare frames. An optional vision summary sends a montage to the endpoint.', 'read', {
      count: { type: 'integer', minimum: 2, maximum: 4, default: 3 },
      intervalMs: { type: 'integer', minimum: 200, maximum: 5000, default: 1000 },
      crop, ...target,
      prompt: { type: 'string', minLength: 1, description: 'Request a summary when a vision key is configured.' },
      savePath: { type: 'string', minLength: 1, description: 'Montage output inside debugDir.' },
    }),
  ];
}

export const TOOL_SPECS = Object.freeze(toolSpecs());

export const TOOL_SUMMARIES = Object.freeze({
  cua_status: { zh: '检查桌面目标、可用工具和预演默认值。', en: 'Check desktop targets, tools and preview defaults.' },
  cua_act: { zh: '定位并预演或操作窗口。', en: 'Locate targets and plan or operate a window.' },
  cua_qq_send_sticker: { zh: '预演或发送经授权的 QQ 表情包。', en: 'Plan or send an authorized QQ sticker.' },
  cua_locate_text: { zh: '本地识别文字并返回屏幕坐标。', en: 'Find screen coordinates with local OCR.' },
  cua_observe_change: { zh: '比较画面变化，可附视觉摘要。', en: 'Compare frames with an optional vision summary.' },
});
