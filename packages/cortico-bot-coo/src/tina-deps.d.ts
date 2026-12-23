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
      flushAllLedgers(): Promise<unknown[]>;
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
  export function createSelfEvoHook(options: { mode: Mode; dbPath: string }): {
    beforeRequest(ctx: {
      outbound: ContextRecord[];
      sessionId: string;
      userText: string;
      role: string;
      activeTools: string[];
      spec: { model: string };
    }): { mutated: boolean; outbound: ContextRecord[] };
    afterTool(ctx: {
      sessionId: string;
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
    };
    close(): void;
  };
}
