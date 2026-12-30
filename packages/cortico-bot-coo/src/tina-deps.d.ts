/** The two JS packages expose only these operations to the Persona. */
declare module 'cortico-self-mem/tools' {
  export interface MemoryTool {
    name: string;
    tags: string[];
    parameters: {
      type: 'object';
      properties: Record<string, { description?: string; type: string }>;
      required?: string[];
    };
  }
  export function createSelfMemToolkitV2(mem: null): { declarations: MemoryTool[] };
}

declare module 'cortico-self-mem/cortico' {
  export function createCorticoSelfMemFacet(options: {
    dataDir: string;
    agentId: string;
    canvasFilename: string;
    captureReasoning: false;
    sharedSourcesDb: false;
    toolSurface: 'v2';
    ledgerMode: 'wal';
    allowSelfPatch: boolean;
  }): {
    tools: Array<{ name: string; handler(args: Record<string, unknown>): Promise<string> }>;
    mem: {
      getSystemBlock(options: {
        agentId: string;
        forceRefresh: boolean;
        includeFooter: false;
        includePulse: false;
      }): Promise<{ text: string }>;
    };
    close(): Promise<void>;
  };
}

declare module 'cortico-self-evo/hook' {
  import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';

  export type Mode = 'off' | 'shadow' | 'active';
  export function createSelfEvoHook(options: { mode: Mode; dbPath: string; maxTokensPerSession?: number | null; maxCardsPerRound?: number }): {
    beforeRequest(ctx: {
      outbound: ContextRecord[];
      sessionId: string;
      modelFamily: string;
      turnId: string;
      taskId?: string | null;
      userText: string;
      role: string;
      activeTools: string[];
      spec: { model: string };
    }): {
      mutated: boolean;
      outbound: ContextRecord[];
      admit?: (text: string, commit: () => boolean, show?: boolean) => boolean;
    };
    afterTool(ctx: {
      sessionId: string;
      turnId: string;
      taskId?: string | null;
      callId?: string;
      tool: string;
      args: Record<string, unknown>;
      receipt: string;
      failed?: boolean;
    }): void;
    getStats(): {
      mode: Mode;
      beforeCalls: number;
      afterCalls: number;
      activeInjected: number;
      shadowLogged: number;
      failOpenErrors: number;
      observedRetries: number;
      independentSamples: number;
    };
    close(): void;
  };
}

declare module 'cortico-self-evo/telemetry-signals.mjs' {
  export function extractToolErrorCode(receipt: string, failed?: boolean): string | null;
  export function mobileOperation(fields: Record<string, unknown>): string | undefined;
  export function receiptState(fields: Record<string, unknown>, failed?: boolean): import('./review/facts.ts').Result;
  export function interpretReceipt(name: string, text: string, failed?: boolean, args?: Record<string, unknown>, callId?: string):
    import('./review/facts.ts').Fact;
}
