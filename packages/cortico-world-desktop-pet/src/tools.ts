/**
 * Tool declarations; `DesktopPetWorld.tools()` binds the handlers. Descriptions are English whatever the
 * model-text language; the character caps on what the person reads follow the app language (`capFor`).
 */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef } from 'cortico/core/types.ts';
import { BUBBLE_SIZE_MAX, BUBBLE_SIZE_MIN, PET_ACTIONS, SCALE_MAX, SCALE_MIN, USER_MAX } from './config.ts';
import { capFor } from './i18n/index.ts';
import { MOVE_PARAMS_MAX } from './packs.ts';

/** Longest `pet_ask` option, in characters as seen, for Chinese, Japanese and Korean. */
export const ASK_OPTION_MAX = 40;
export const IMAGES_MAX = 8;
export const WALK_TIMEOUT_MS = 30_000;

/** The declarations with the caps of the app language `language`. */
export const petToolDecls = (language: Language = 'zh'): Array<Omit<ToolDef, 'handler'>> => [
  {
    name: 'pet_say',
    tags: ['speak'],
    description: 'Queue a desktop pet bubble. Text and actions require a connected pet window and replace a pending question. Display times are estimates.',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'Bubble text. 【action, action】 plays before a new bubble. <action> plays inline. An empty script accepts images alone.' },
        images: { type: 'array', items: { type: 'string' }, description: `Up to ${IMAGES_MAX} image handles from [blob …] lines. Images appear in desktop pet chat only.` },
      },
      required: ['script'],
    },
  },
  {
    name: 'pet_ask',
    tags: ['speak'],
    description: 'Send a desktop pet question, replacing any pending one. Returns immediately. A later [answer] event reports a reply or dismissal.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question text.' },
        options: { type: 'array', items: { type: 'string' }, maxItems: 3, description: `Up to 3 options, each cut to ${capFor(ASK_OPTION_MAX, language)} characters. An empty array allows free text alone.` },
        allowOwnAnswer: { type: 'boolean', description: 'Allow a written answer. Defaults to true. If false, at least one option is required.' },
      },
      required: ['question', 'options'],
    },
  },
  {
    name: 'pet_move_to',
    tags: ['act'],
    description: `Move the pet on its screen. Returns on arrival, interruption or a ${WALK_TIMEOUT_MS / 1000}-second timeout.`,
    parameters: {
      type: 'object',
      properties: {
        to: { description: 'Target: a number from 0 to 1 (a fraction of the width of the screen the pet is on, 0 leftmost, 1 rightmost), left / center / right / cursor (the horizontal position of the mouse pointer), or the id of one of the current figure\'s own targets.', anyOf: [{ type: 'number', minimum: 0, maximum: 1 }, { type: 'string' }] },
        run: { type: 'boolean', description: 'true to run; walks by default.' },
        params: { type: 'array', items: { type: 'number' }, maxItems: MOVE_PARAMS_MAX, description: 'Only for a figure\'s own target that takes numbers: them, in the order the environment section lists them.' },
      },
      required: ['to'],
    },
  },
  {
    name: 'pet_set',
    tags: ['act'],
    description: "Change the supplied desktop pet settings. Items requiring approval wait for the person's decision in the bubble.",
    parameters: {
      type: 'object',
      properties: {
        figure: { type: 'string', description: 'Figure: coo, or the id of an installed figure. Switching to a figure pack without a scheme puts on its first one. A figure goes on at the size it last had on screen, unless scale is given too.' },
        scheme: { type: 'string', description: 'The dress of the current figure (or of the one being switched to): a preset id, or one option per axis joined with - in axis order (for Coo: palette-head-side-glasses-neck).' },
        roam: { type: 'string', enum: ['free', 'calm', 'off'], description: 'Walking about: free walks often, calm mostly stays put, off does not wander.' },
        snoreSeconds: { type: 'integer', minimum: 0, maximum: 3600, description: 'Seconds of snoring each time you fall asleep; 0 snores until you wake.' },
        sound: { type: 'boolean', description: 'Sound effects on or off.' },
        scale: { type: 'number', minimum: SCALE_MIN, maximum: SCALE_MAX, description: 'Size on screen, 1 being the default.' },
        bubbleSize: { type: 'number', minimum: BUBBLE_SIZE_MIN, maximum: BUBBLE_SIZE_MAX, description: "Width, padding, corners and tail of the speech bubbles (yours and the person's), 1 being the default; the text keeps its size." },
        fontSize: { type: 'number', minimum: BUBBLE_SIZE_MIN, maximum: BUBBLE_SIZE_MAX, description: 'Size of the text in the speech bubbles, 1 being the default; the bubbles keep their width.' },
        theme: { type: 'string', enum: ['dark', 'light'], description: 'dark is night (light body), light is day (dark body).' },
        hoverButtons: { type: 'array', items: { type: 'string', enum: [...PET_ACTIONS] }, maxItems: 6, description: 'The buttons beside you while the mouse pointer rests on you; your right-click menu shows the same ones, beside the settings, pause and quit the app provides. An empty list takes every hover button away, from the menu too.' },
        user: { type: 'string', maxLength: capFor(USER_MAX, language), description: `What you call the person, at most ${capFor(USER_MAX, language)} characters.` },
      },
    },
  },
  {
    name: 'pet_quiet',
    tags: ['act'],
    description: 'Temporarily adjust pet sounds and roaming without changing saved settings. Ends after the interval, when minutes is 0 or when the person adjusts either setting.',
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'number', minimum: 0, maximum: 1440, description: 'Minutes of quiet.' },
        sound: { type: 'boolean', description: 'Sound effects during the quiet; default false.' },
        roam: { type: 'string', enum: ['off', 'calm'], description: 'Walking during the quiet; default off.' },
      },
      required: ['minutes'],
    },
  },
  {
    name: 'pet_act',
    tags: ['act'],
    description: 'Play expressions or motions on the pet without speech. Returns immediately. Held actions persist until the next action.',
    parameters: {
      type: 'object',
      properties: {
        actions: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 6, description: 'Expression or motion words, played in order.' },
      },
      required: ['actions'],
    },
  },
  {
    name: 'pet_see_self',
    tags: ['read', 'snapshot'],
    description: 'Capture the visible desktop pet on a grey background with no desktop or bubbles. Includes the figure and dress names. Requires a connected, visible pet window.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];
