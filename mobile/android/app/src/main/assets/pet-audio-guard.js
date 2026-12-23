// Phone-local WebView guard: prevents silent AudioMix wakelock retention, enforces sound=false,
// preserves deferred WebAudio buffers/graphs across mute->unmute transitions, and suspends rAF.
(() => {
  if (window.__cooAudioGuardInstalled) return;
  window.__cooAudioGuardInstalled = true;

  const isIconMode = /[?&]icon=1(?:&|$)/.test(location.search);
  let suspended = false;
  let soundEnabled = false;
  const idleSuspendMs = 1500;

  const contexts = new Set();
  const mediaElements = new Set();
  const deferredBuffers = new WeakMap();
  const OrigAudioContext = window.AudioContext || window.webkitAudioContext;
  const OrigOfflineAudioContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const OrigAudio = window.Audio;
  const origPlay = window.HTMLMediaElement && window.HTMLMediaElement.prototype.play;
  const origRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  const origCancelRaf = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;

  const MAX_PENDING_NODES = 256;
  const MAX_PENDING_GRAPH_OPS = 1024;
  let sharedOfflineCtx = null;

  let nextRafId = 1;
  const activeRafMap = new Map();
  const deferredRafs = [];

  function canOutputAudio() {
    return !isIconMode && !suspended && soundEnabled;
  }

  function makeAudioError(message, name) {
    if (typeof DOMException === 'function') {
      return new DOMException(message, name);
    }
    const err = new Error(message);
    err.name = name;
    return err;
  }

  function channelIndexError(message) {
    return makeAudioError(message, 'IndexSizeError');
  }

  function getSharedOfflineContext() {
    if (!OrigOfflineAudioContext) return null;
    if (!sharedOfflineCtx) {
      try {
        sharedOfflineCtx = new OrigOfflineAudioContext(1, 1, 44100);
      } catch {
        sharedOfflineCtx = null;
      }
    }
    return sharedOfflineCtx;
  }

  function cloneAudioDataBuffer(audioData) {
    if (audioData instanceof ArrayBuffer) {
      try { return audioData.slice(0); } catch { return null; }
    }
    if (audioData && ArrayBuffer.isView(audioData) && audioData.buffer) {
      try {
        return audioData.buffer.slice(audioData.byteOffset, audioData.byteOffset + audioData.byteLength);
      } catch {
        return null;
      }
    }
    return null;
  }

  function decodeWithContext(targetCtx, arrayBuf, ok, err) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const succeed = (audioBuffer) => {
        if (settled) return;
        settled = true;
        if (typeof ok === 'function') {
          try { ok(audioBuffer); } catch {}
        }
        resolve(audioBuffer);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        if (typeof err === 'function') {
          try { err(error); } catch {}
        }
        reject(error);
      };
      try {
        const ret = targetCtx.decodeAudioData(arrayBuf, succeed, fail);
        if (ret && typeof ret.then === 'function') {
          ret.then(succeed, fail);
        }
      } catch (syncErr) {
        fail(syncErr);
      }
    });
  }

  function createDeferredPcmBuffer(channels, length, rate) {
    const numCh = Math.max(1, Number(channels) || 1);
    const len = Math.max(0, Number(length) || 0);
    const sampleRate = Number(rate) || 44100;
    const channelArrays = Array.from({ length: numCh }, () => new Float32Array(len));
    const realizedByCtx = new WeakMap();

    const syncChannelsToNative = (nativeBuf) => {
      for (let c = 0; c < numCh; c += 1) {
        if (typeof nativeBuf.copyToChannel === 'function') {
          nativeBuf.copyToChannel(channelArrays[c], c, 0);
        } else if (typeof nativeBuf.getChannelData === 'function') {
          const dst = nativeBuf.getChannelData(c);
          if (dst && typeof dst.set === 'function') dst.set(channelArrays[c]);
        }
      }
    };

    const bufferObj = {
      numberOfChannels: numCh,
      length: len,
      sampleRate,
      duration: sampleRate > 0 ? len / sampleRate : 0,
      getChannelData(channel) {
        const idx = channel | 0;
        if (idx < 0 || idx >= numCh) throw channelIndexError('Channel index out of range');
        return channelArrays[idx];
      },
      copyFromChannel(destination, channelNumber, bufferOffset = 0) {
        const idx = channelNumber | 0;
        if (idx < 0 || idx >= numCh) throw channelIndexError('Channel index out of range');
        const src = channelArrays[idx];
        const start = Math.max(0, bufferOffset | 0);
        const count = Math.min(destination.length, Math.max(0, src.length - start));
        if (count > 0) destination.set(src.subarray(start, start + count), 0);
      },
      copyToChannel(source, channelNumber, bufferOffset = 0) {
        const idx = channelNumber | 0;
        if (idx < 0 || idx >= numCh) throw channelIndexError('Channel index out of range');
        const dst = channelArrays[idx];
        const start = Math.max(0, bufferOffset | 0);
        const count = Math.min(source.length, Math.max(0, dst.length - start));
        if (count > 0) dst.set(source.subarray(0, count), start);
      },
    };

    deferredBuffers.set(bufferObj, {
      kind: 'pcm',
      materializeSync(realCtx) {
        if (!realCtx || typeof realCtx.createBuffer !== 'function') return null;
        let nativeBuf = realizedByCtx.get(realCtx);
        if (!nativeBuf) {
          nativeBuf = realCtx.createBuffer(numCh, len, sampleRate);
          realizedByCtx.set(realCtx, nativeBuf);
        }
        syncChannelsToNative(nativeBuf);
        return nativeBuf;
      },
    });
    return bufferObj;
  }

  function makeStubParam(ownerNode, paramProp, defaultValue, onAssign) {
    let val = defaultValue;
    const param = {
      __cooOwnerNode: ownerNode,
      __cooParamProp: paramProp,
      get value() { return val; },
      set value(v) { val = Number(v) || 0; if (onAssign) onAssign('value', val); },
      get defaultValue() { return defaultValue; },
      setValueAtTime(v, t) { val = Number(v) || 0; if (onAssign) onAssign('setValueAtTime', [val, t]); return param; },
      linearRampToValueAtTime(v, t) { val = Number(v) || 0; if (onAssign) onAssign('linearRampToValueAtTime', [val, t]); return param; },
      exponentialRampToValueAtTime(v, t) { val = Number(v) || 0; if (onAssign) onAssign('exponentialRampToValueAtTime', [val, t]); return param; },
      setTargetAtTime(v, t, tc) { val = Number(v) || 0; if (onAssign) onAssign('setTargetAtTime', [val, t, tc]); return param; },
      setValueCurveAtTime() { return param; },
      cancelScheduledValues() { return param; },
      cancelAndHoldAtTime() { return param; },
    };
    return param;
  }

  function isPendingTarget(dest) {
    if (!dest) return false;
    if (dest.__cooPendingConnectOnly) return true;
    if (dest.__cooOwnerNode && dest.__cooOwnerNode.__cooPendingConnectOnly) return true;
    return false;
  }

  function unwrapTarget(dest) {
    if (!dest) return dest;
    if (dest.__cooRealNode) return dest.__cooRealNode;
    if (dest.__cooOwnerNode && dest.__cooOwnerNode.__cooRealNode && dest.__cooParamProp) {
      return dest.__cooOwnerNode.__cooRealNode[dest.__cooParamProp];
    }
    return dest;
  }

  function wrapRealConnect(node) {
    if (!node || typeof node.connect !== 'function' || node.__cooConnectWrapped) return node;
    const origConnect = node.connect.bind(node);
    const origDisconnect = typeof node.disconnect === 'function' ? node.disconnect.bind(node) : null;
    node.connect = function (dest, ...rest) {
      const target = unwrapTarget(dest);
      if (isPendingTarget(target)) return dest;
      return origConnect(target, ...rest);
    };
    if (origDisconnect) {
      node.disconnect = function (...args) {
        const resolved = args.map((arg) => unwrapTarget(arg));
        return origDisconnect(...resolved);
      };
    }
    node.__cooConnectWrapped = true;
    return node;
  }

  function createGuardedContext(options) {
    if (!OrigAudioContext) return null;
    let real = null;
    let closed = false;
    let idleTimer = 0;
    let resumeOnWake = false;
    const activeSources = new Set();
    const listeners = new Map();
    const pendingNodes = [];
    const pendingNodeSet = new Set();
    const pendingGraphOps = [];
    const pendingDecodes = [];
    const stubDestination = {
      __cooIsStubDestination: true,
      __cooPendingConnectOnly: false,
      context: null,
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      connect() { return stubDestination; },
      disconnect() {},
    };
    const stubListener = {
      positionX: makeStubParam(null, null, 0), positionY: makeStubParam(null, null, 0), positionZ: makeStubParam(null, null, 0),
      forwardX: makeStubParam(null, null, 0), forwardY: makeStubParam(null, null, 0), forwardZ: makeStubParam(null, null, -1),
      upX: makeStubParam(null, null, 0), upY: makeStubParam(null, null, 1), upZ: makeStubParam(null, null, 0),
      setPosition() {}, setOrientation() {},
    };

    function clearIdle() {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
    }

    function scheduleIdleSuspend() {
      clearIdle();
      if (closed || !real) return;
      idleTimer = setTimeout(() => {
        idleTimer = 0;
        if (!closed && real && activeSources.size === 0 && real.state === 'running') {
          resumeOnWake = false;
          try { real.suspend().catch(() => {}); } catch {}
        }
      }, idleSuspendMs);
    }

    function wrapSourceNode(source, realCtx, isBufferSource) {
      wrapRealConnect(source);
      const origStart = typeof source.start === 'function' ? source.start.bind(source) : null;
      const origStop = typeof source.stop === 'function' ? source.stop.bind(source) : null;
      let tracked = false;

      if (isBufferSource) {
        let bufferDesc = null;
        let proto = source;
        while (proto && !bufferDesc) {
          bufferDesc = Object.getOwnPropertyDescriptor(proto, 'buffer');
          if (!bufferDesc) proto = Object.getPrototypeOf(proto);
        }
        const origSet = bufferDesc && typeof bufferDesc.set === 'function' ? bufferDesc.set : null;
        const origGet = bufferDesc && typeof bufferDesc.get === 'function' ? bufferDesc.get : null;
        let currentBuffer = origGet ? origGet.call(source) : source.buffer;

        Object.defineProperty(source, 'buffer', {
          configurable: true,
          enumerable: true,
          get() {
            if (origGet && !(currentBuffer && deferredBuffers.has(currentBuffer))) {
              return origGet.call(source);
            }
            return currentBuffer;
          },
          set(val) {
            const spec = val && deferredBuffers.get(val);
            if (!spec) {
              currentBuffer = val;
              if (origSet) origSet.call(source, val);
              return;
            }
            const nativeBuf = spec.materializeSync(realCtx);
            currentBuffer = nativeBuf;
            if (origSet) origSet.call(source, nativeBuf);
          },
        });
      }

      const markDone = () => {
        if (!tracked) return;
        tracked = false;
        activeSources.delete(source);
        if (activeSources.size === 0) scheduleIdleSuspend();
      };
      if (typeof source.addEventListener === 'function') {
        source.addEventListener('ended', markDone);
      }
      if (origStart) {
        source.start = function (...args) {
          if (!canOutputAudio()) return;
          clearIdle();
          if (real && real.state === 'suspended') {
            try { real.resume().catch(() => {}); } catch {}
          }
          tracked = true;
          activeSources.add(source);
          try {
            return origStart(...args);
          } catch (err) {
            markDone();
            throw err;
          } finally {
            scheduleIdleSuspend();
          }
        };
      }
      if (origStop) {
        source.stop = function (...args) {
          try { return origStop(...args); }
          finally { markDone(); }
        };
      }
      return source;
    }

    function referencesLazyNode(ref, targetNode) {
      return !!ref && (ref === targetNode || ref.__cooOwnerNode === targetNode);
    }

    function opReferencesNode(op, targetNode) {
      if (!op || !targetNode) return false;
      if (op.node === targetNode) return true;
      if (referencesLazyNode(op.dest, targetNode)) return true;
      if (Array.isArray(op.args)) {
        for (let i = 0; i < op.args.length; i += 1) {
          if (referencesLazyNode(op.args[i], targetNode)) return true;
        }
      }
      return false;
    }

    function purgeLazyNode(targetNode) {
      if (!targetNode) return;
      pendingNodeSet.delete(targetNode);
      const idx = pendingNodes.indexOf(targetNode);
      if (idx >= 0) pendingNodes.splice(idx, 1);
      for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
        if (opReferencesNode(pendingGraphOps[i], targetNode)) {
          pendingGraphOps.splice(i, 1);
        }
      }
      if (typeof targetNode.__cooRelease === 'function') {
        targetNode.__cooRelease();
      }
    }

    function normalizeConnectPort(rest, idx) {
      if (!Array.isArray(rest) || idx >= rest.length || rest[idx] === undefined) return 0;
      return rest[idx];
    }

    function sameConnectRest(a, b) {
      const lenA = Array.isArray(a) ? a.length : 0;
      const lenB = Array.isArray(b) ? b.length : 0;
      if (lenA <= 2 && lenB <= 2) {
        return normalizeConnectPort(a, 0) === normalizeConnectPort(b, 0)
          && normalizeConnectPort(a, 1) === normalizeConnectPort(b, 1);
      }
      if (lenA !== lenB) return false;
      for (let i = 0; i < lenA; i += 1) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    function isSameConnectOp(a, b) {
      if (!a || !b || a.type !== 'connect' || b.type !== 'connect') return false;
      return a.node === b.node && a.dest === b.dest && sameConnectRest(a.rest, b.rest);
    }

    function isSameDisconnectOp(a, b) {
      if (!a || !b || a.type !== 'disconnect' || b.type !== 'disconnect') return false;
      if (a.node !== b.node) return false;
      const argsA = Array.isArray(a.args) ? a.args : [];
      const argsB = Array.isArray(b.args) ? b.args : [];
      if (argsA.length !== argsB.length) return false;
      for (let i = 0; i < argsA.length; i += 1) {
        if (argsA[i] !== argsB[i]) return false;
      }
      return true;
    }

    function isDestinationTarget(dest) {
      return !!dest && (dest.__cooIsStubDestination || dest === wrapper.destination);
    }

    function isLazyRefValid(ref) {
      if (!ref) return false;
      if (ref.__cooIsStubDestination) return true;
      if (ref.__cooConsumed) return false;
      if (ref.__cooOwnerNode) {
        const owner = ref.__cooOwnerNode;
        if (owner.__cooConsumed) return false;
        if (owner.__cooPendingConnectOnly && !owner.__cooRealNode && !pendingNodeSet.has(owner)) {
          return false;
        }
        return true;
      }
      if (ref.__cooPendingConnectOnly && !ref.__cooRealNode && !pendingNodeSet.has(ref)) {
        return false;
      }
      return true;
    }

    function isGraphOpValid(op) {
      if (!op || !isLazyRefValid(op.node)) return false;
      if (op.type === 'connect') return isLazyRefValid(op.dest);
      if (op.type === 'disconnect' && Array.isArray(op.args)) {
        for (let i = 0; i < op.args.length; i += 1) {
          const arg = op.args[i];
          if (arg && typeof arg === 'object' && !isLazyRefValid(arg)) return false;
        }
      }
      return true;
    }

    function pruneStaleGraphOps() {
      for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
        if (!isGraphOpValid(pendingGraphOps[i])) {
          pendingGraphOps.splice(i, 1);
        }
      }
    }

    function cancelConnectOpsForDisconnect(op) {
      const node = op.node;
      const args = Array.isArray(op.args) ? op.args : [];
      if (args.length === 0) {
        for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
          if (pendingGraphOps[i].node === node) {
            pendingGraphOps.splice(i, 1);
          }
        }
        return true;
      }
      const first = args[0];
      if (typeof first === 'number') {
        let removed = 0;
        for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
          const item = pendingGraphOps[i];
          if (item.type === 'connect' && item.node === node
              && normalizeConnectPort(item.rest, 0) === first) {
            pendingGraphOps.splice(i, 1);
            removed += 1;
          }
        }
        return removed > 0;
      }
      const hasOutput = args.length >= 2 && args[1] !== undefined;
      const hasInput = args.length >= 3 && args[2] !== undefined;
      let removed = 0;
      for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
        const item = pendingGraphOps[i];
        if (item.type !== 'connect' || item.node !== node || item.dest !== first) continue;
        if (hasOutput && normalizeConnectPort(item.rest, 0) !== args[1]) continue;
        if (hasInput && normalizeConnectPort(item.rest, 1) !== args[2]) continue;
        pendingGraphOps.splice(i, 1);
        removed += 1;
      }
      return removed > 0;
    }

    function recordGraphOp(op) {
      if (!op || !op.node) return;
      if (op.type === 'connect') {
        if (!op.dest) return;
        for (let i = 0; i < pendingGraphOps.length; i += 1) {
          if (isSameConnectOp(pendingGraphOps[i], op)) {
            return;
          }
        }
      } else if (op.type === 'disconnect') {
        if (cancelConnectOpsForDisconnect(op)) {
          return;
        }
        for (let i = 0; i < pendingGraphOps.length; i += 1) {
          if (isSameDisconnectOp(pendingGraphOps[i], op)) {
            return;
          }
        }
      }

      if (pendingGraphOps.length >= MAX_PENDING_GRAPH_OPS) {
        pruneStaleGraphOps();
      }
      if (pendingGraphOps.length >= MAX_PENDING_GRAPH_OPS) {
        // Never evict early established edges via shift(). At most displace a trailing disconnect
        // or the newest non-destination op so destination root connections still fit.
        if (op.type === 'connect' && isDestinationTarget(op.dest)) {
          let victimIdx = -1;
          for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
            if (pendingGraphOps[i].type === 'disconnect') {
              victimIdx = i;
              break;
            }
          }
          if (victimIdx < 0) {
            for (let i = pendingGraphOps.length - 1; i >= 0; i -= 1) {
              const item = pendingGraphOps[i];
              if (!(item.type === 'connect' && isDestinationTarget(item.dest))) {
                victimIdx = i;
                break;
              }
            }
          }
          if (victimIdx >= 0) {
            pendingGraphOps.splice(victimIdx, 1);
          } else {
            return;
          }
        } else {
          return;
        }
      }
      pendingGraphOps.push(op);
    }

    function isConsumedTarget(target) {
      return !!target && (target.__cooConsumed || (target.__cooOwnerNode && target.__cooOwnerNode.__cooConsumed));
    }

    function makeLazyNode(methodName, args, isSource) {
      const nodeListeners = new Map();
      const paramOps = [];
      const paramValues = {};
      const scalarProps = {
        buffer: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        type: 'sine',
        fftSize: 2048,
        onended: null,
      };
      let realNode = null;
      let consumedWhileMuted = false;

      const forwardProp = (prop) => ({
        enumerable: true,
        configurable: true,
        get() { return realNode && (prop in realNode) ? realNode[prop] : scalarProps[prop]; },
        set(v) {
          if (consumedWhileMuted && !realNode) return;
          scalarProps[prop] = v;
          if (realNode && (prop in realNode || prop === 'buffer' || prop === 'onended')) {
            try { realNode[prop] = v; } catch {}
          }
        },
      });

      const node = {
        __cooPendingConnectOnly: true,
        get __cooRealNode() { return realNode; },
        get __cooConsumed() { return consumedWhileMuted; },
        context: wrapper,
        numberOfInputs: isSource ? 0 : 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
        frequencyBinCount: 1024,
        connect(dest, ...rest) {
          if (realNode) {
            const target = dest && dest.__cooIsStubDestination ? wrapper.destination : unwrapTarget(dest);
            if (target && !isPendingTarget(target)) realNode.connect(target, ...rest);
            return dest || node;
          }
          if (!consumedWhileMuted && dest && !isConsumedTarget(dest)) {
            recordGraphOp({ type: 'connect', node, dest, rest });
          }
          return dest || node;
        },
        disconnect(...a) {
          if (realNode) {
            realNode.disconnect(...a.map((arg) => (arg && arg.__cooIsStubDestination ? wrapper.destination : unwrapTarget(arg))));
            return;
          }
          if (!consumedWhileMuted) {
            recordGraphOp({ type: 'disconnect', node, args: a });
          }
        },
        start(...a) {
          if (realNode) {
            return typeof realNode.start === 'function' ? realNode.start(...a) : undefined;
          }
          if (canOutputAudio() && !consumedWhileMuted) {
            const ctx = ensureReal();
            if (ctx && realNode && typeof realNode.start === 'function') {
              return realNode.start(...a);
            }
          }
          if (consumedWhileMuted) return;
          consumedWhileMuted = true;
          try {
            if (typeof scalarProps.onended === 'function') {
              try { scalarProps.onended(); } catch {}
            }
            const ended = nodeListeners.get('ended');
            if (ended) {
              for (const fn of Array.from(ended)) {
                try { fn(); } catch {}
              }
            }
          } finally {
            purgeLazyNode(node);
          }
        },
        stop(...a) {
          if (realNode) {
            return typeof realNode.stop === 'function' ? realNode.stop(...a) : undefined;
          }
          if (consumedWhileMuted) return;
          consumedWhileMuted = true;
          purgeLazyNode(node);
        },
        addEventListener(name, fn) {
          if (realNode && typeof realNode.addEventListener === 'function') realNode.addEventListener(name, fn);
          if (consumedWhileMuted && !realNode) return;
          if (!nodeListeners.has(name)) nodeListeners.set(name, new Set());
          nodeListeners.get(name).add(fn);
        },
        removeEventListener(name, fn) {
          if (realNode && typeof realNode.removeEventListener === 'function') realNode.removeEventListener(name, fn);
          nodeListeners.get(name)?.delete(fn);
        },
        dispatchEvent() { return true; },
        getByteFrequencyData(arr) { if (realNode) realNode.getByteFrequencyData(arr); else if (arr && arr.fill) arr.fill(0); },
        getByteTimeDomainData(arr) { if (realNode) realNode.getByteTimeDomainData(arr); else if (arr && arr.fill) arr.fill(128); },
        getFloatFrequencyData(arr) { if (realNode) realNode.getFloatFrequencyData(arr); else if (arr && arr.fill) arr.fill(-100); },
        getFloatTimeDomainData(arr) { if (realNode) realNode.getFloatTimeDomainData(arr); else if (arr && arr.fill) arr.fill(0); },
        __cooRelease() {
          consumedWhileMuted = true;
          scalarProps.buffer = null;
          scalarProps.onended = null;
          nodeListeners.clear();
          paramOps.length = 0;
        },
        __materializeNode(ctx) {
          if (realNode || consumedWhileMuted || !ctx || typeof ctx[methodName] !== 'function') return;
          const raw = ctx[methodName](...args);
          realNode = isSource ? wrapSourceNode(raw, ctx, methodName === 'createBufferSource') : wrapRealConnect(raw);
          node.__cooPendingConnectOnly = false;
          if (isSource && methodName === 'createBufferSource' && scalarProps.buffer !== null && scalarProps.buffer !== undefined) {
            try { realNode.buffer = scalarProps.buffer; } catch {}
          }
          for (const prop of ['loop', 'loopStart', 'loopEnd', 'type', 'fftSize', 'onended']) {
            if (prop === 'type' && methodName !== 'createOscillator' && methodName !== 'createBiquadFilter') continue;
            if ((prop === 'loop' || prop === 'loopStart' || prop === 'loopEnd') && methodName !== 'createBufferSource') continue;
            if (prop === 'fftSize' && methodName !== 'createAnalyser') continue;
            try {
              if (scalarProps[prop] !== undefined && prop in realNode) realNode[prop] = scalarProps[prop];
            } catch {}
          }
          for (const [k, v] of Object.entries(paramValues)) {
            if (realNode[k]) realNode[k].value = v;
          }
          for (const item of paramOps) {
            if (realNode[item.prop] && typeof realNode[item.prop][item.op] === 'function') {
              realNode[item.prop][item.op](...item.payload);
            }
          }
          for (const [name, fns] of nodeListeners.entries()) {
            if (typeof realNode.addEventListener === 'function') {
              for (const fn of fns) realNode.addEventListener(name, fn);
            }
          }
          scalarProps.buffer = null;
          if ('onended' in realNode) scalarProps.onended = null;
          nodeListeners.clear();
          paramOps.length = 0;
        },
      };

      for (const prop of Object.keys(scalarProps)) {
        Object.defineProperty(node, prop, forwardProp(prop));
      }

      const recordParam = (prop) => (op, payload) => {
        if (realNode && realNode[prop]) {
          if (op === 'value') realNode[prop].value = payload;
          else if (typeof realNode[prop][op] === 'function') realNode[prop][op](...payload);
          return;
        }
        if (consumedWhileMuted) return;
        if (op === 'value') paramValues[prop] = payload;
        else paramOps.push({ prop, op, payload });
      };

      node.gain = makeStubParam(node, 'gain', 1, recordParam('gain'));
      node.frequency = makeStubParam(node, 'frequency', 440, recordParam('frequency'));
      node.detune = makeStubParam(node, 'detune', 0, recordParam('detune'));
      node.Q = makeStubParam(node, 'Q', 1, recordParam('Q'));
      node.pan = makeStubParam(node, 'pan', 0, recordParam('pan'));
      node.delayTime = makeStubParam(node, 'delayTime', 0, recordParam('delayTime'));
      node.playbackRate = makeStubParam(node, 'playbackRate', 1, recordParam('playbackRate'));
      node.threshold = makeStubParam(node, 'threshold', -24, recordParam('threshold'));
      node.knee = makeStubParam(node, 'knee', 30, recordParam('knee'));
      node.ratio = makeStubParam(node, 'ratio', 12, recordParam('ratio'));
      node.attack = makeStubParam(node, 'attack', 0.003, recordParam('attack'));
      node.release = makeStubParam(node, 'release', 0.25, recordParam('release'));

      pendingNodes.push(node);
      pendingNodeSet.add(node);
      while (pendingNodes.length > MAX_PENDING_NODES) {
        purgeLazyNode(pendingNodes[0]);
      }
      return node;
    }

    function materializePending(ctx) {
      if (!ctx || (pendingNodes.length === 0 && pendingGraphOps.length === 0 && pendingDecodes.length === 0)) return;
      const nodesBatch = pendingNodes.splice(0, pendingNodes.length);
      pendingNodeSet.clear();
      const opsBatch = pendingGraphOps.splice(0, pendingGraphOps.length);
      const decodesBatch = pendingDecodes.splice(0, pendingDecodes.length);
      // Phase 1: Instantiate every pending node first so forward/reverse connections both resolve.
      for (const lazy of nodesBatch) {
        try { lazy.__materializeNode(ctx); } catch {}
      }
      // Phase 2: Replay all connect and disconnect operations in recorded order.
      for (const op of opsBatch) {
        try {
          const src = unwrapTarget(op.node);
          if (!src || isPendingTarget(src)) continue;
          if (op.type === 'connect') {
            const target = op.dest && op.dest.__cooIsStubDestination ? ctx.destination : unwrapTarget(op.dest);
            if (target && !isPendingTarget(target)) {
              src.connect(target, ...op.rest);
            }
          } else if (op.type === 'disconnect') {
            const resolvedArgs = op.args.map((arg) => (arg && arg.__cooIsStubDestination ? ctx.destination : unwrapTarget(arg)));
            src.disconnect(...resolvedArgs);
          }
        } catch {}
      }
      // Phase 3: Flush queued decodeAudioData requests if OfflineAudioContext was unavailable while muted.
      for (const req of decodesBatch) {
        if (typeof ctx.decodeAudioData === 'function') {
          decodeWithContext(ctx, req.buffer, req.ok, req.err).then(req.resolve, req.reject);
        } else {
          const unsupportedErr = new TypeError('decodeAudioData unavailable');
          if (typeof req.err === 'function') {
            try { req.err(unsupportedErr); } catch {}
          }
          req.reject(unsupportedErr);
        }
      }
    }

    function ensureReal() {
      if (closed || !canOutputAudio()) return null;
      if (!real) {
        real = options === undefined ? new OrigAudioContext() : new OrigAudioContext(options);
        if (typeof real.addEventListener === 'function') {
          real.addEventListener('statechange', () => {
            const set = listeners.get('statechange');
            if (set) for (const fn of set) { try { fn(); } catch {} }
            if (typeof wrapper.onstatechange === 'function') {
              try { wrapper.onstatechange(); } catch {}
            }
          });
        }
      }
      materializePending(real);
      return real;
    }

    function forwardNode(methodName, isSource, args) {
      const ctx = ensureReal();
      if (!ctx || typeof ctx[methodName] !== 'function') {
        return makeLazyNode(methodName, args, isSource);
      }
      const raw = ctx[methodName](...args);
      return isSource ? wrapSourceNode(raw, ctx, methodName === 'createBufferSource') : wrapRealConnect(raw);
    }

    const wrapper = {
      get state() { return closed ? 'closed' : (real ? real.state : 'suspended'); },
      get currentTime() { return real ? real.currentTime : 0; },
      get sampleRate() { return real ? real.sampleRate : 44100; },
      get baseLatency() { return real && typeof real.baseLatency === 'number' ? real.baseLatency : 0; },
      get outputLatency() { return real && typeof real.outputLatency === 'number' ? real.outputLatency : 0; },
      get destination() { return real ? real.destination : stubDestination; },
      get listener() { return real ? real.listener : stubListener; },
      onstatechange: null,
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
      },
      removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
      resume() {
        if (closed || !canOutputAudio()) return Promise.resolve();
        resumeOnWake = false;
        const ctx = ensureReal();
        if (!ctx) return Promise.resolve();
        clearIdle();
        return ctx.resume().then(() => {
          scheduleIdleSuspend();
        }, () => {});
      },
      suspend() {
        resumeOnWake = false;
        clearIdle();
        activeSources.clear();
        if (!real || closed) return Promise.resolve();
        if (real.state === 'suspended' || real.state === 'closed') return Promise.resolve();
        return real.suspend().catch(() => {});
      },
      close() {
        resumeOnWake = false;
        clearIdle();
        activeSources.clear();
        while (pendingNodes.length > 0) {
          purgeLazyNode(pendingNodes[pendingNodes.length - 1]);
        }
        pendingNodeSet.clear();
        pendingGraphOps.length = 0;
        const abortedDecodes = pendingDecodes.splice(0, pendingDecodes.length);
        closed = true;
        contexts.delete(controller);
        for (const req of abortedDecodes) {
          const abortErr = makeAudioError('AudioContext closed before decodeAudioData completed', 'AbortError');
          if (typeof req.err === 'function') {
            try { req.err(abortErr); } catch {}
          }
          req.reject(abortErr);
        }
        if (!real) return Promise.resolve();
        const closing = real;
        real = null;
        return closing.close().catch(() => {});
      },
      createBuffer(channels, length, rate) {
        if (real && typeof real.createBuffer === 'function') {
          return real.createBuffer(channels, length, rate);
        }
        const offlineCtx = getSharedOfflineContext();
        if (offlineCtx && typeof offlineCtx.createBuffer === 'function') {
          return offlineCtx.createBuffer(channels, length, rate);
        }
        return createDeferredPcmBuffer(channels, length, rate);
      },
      decodeAudioData(data, ok, err) {
        if (closed) {
          const closedErr = makeAudioError('Cannot decodeAudioData on a closed AudioContext', 'InvalidStateError');
          if (typeof err === 'function') {
            try { err(closedErr); } catch {}
          }
          return Promise.reject(closedErr);
        }
        const cloned = cloneAudioDataBuffer(data);
        if (!cloned) {
          const invalidErr = new TypeError('Invalid audio data buffer');
          if (typeof err === 'function') {
            try { err(invalidErr); } catch {}
          }
          return Promise.reject(invalidErr);
        }
        const ctx = ensureReal();
        if (ctx && typeof ctx.decodeAudioData === 'function') {
          return decodeWithContext(ctx, cloned, ok, err);
        }
        const offlineCtx = getSharedOfflineContext();
        if (offlineCtx && typeof offlineCtx.decodeAudioData === 'function') {
          return decodeWithContext(offlineCtx, cloned, ok, err);
        }
        return new Promise((resolve, reject) => {
          pendingDecodes.push({ buffer: cloned, ok, err, resolve, reject });
        });
      },
      createBufferSource(...a) { return forwardNode('createBufferSource', true, a); },
      createOscillator(...a) { return forwardNode('createOscillator', true, a); },
      createConstantSource(...a) { return forwardNode('createConstantSource', true, a); },
      createGain(...a) { return forwardNode('createGain', false, a); },
      createBiquadFilter(...a) { return forwardNode('createBiquadFilter', false, a); },
      createDynamicsCompressor(...a) { return forwardNode('createDynamicsCompressor', false, a); },
      createStereoPanner(...a) { return forwardNode('createStereoPanner', false, a); },
      createAnalyser(...a) { return forwardNode('createAnalyser', false, a); },
      createConvolver(...a) { return forwardNode('createConvolver', false, a); },
      createDelay(...a) { return forwardNode('createDelay', false, a); },
      createWaveShaper(...a) { return forwardNode('createWaveShaper', false, a); },
      createChannelSplitter(...a) { return forwardNode('createChannelSplitter', false, a); },
      createChannelMerger(...a) { return forwardNode('createChannelMerger', false, a); },
      createPanner(...a) { return forwardNode('createPanner', false, a); },
      createMediaElementSource(...a) { return forwardNode('createMediaElementSource', false, a); },
      createMediaStreamSource(...a) { return forwardNode('createMediaStreamSource', false, a); },
      createPeriodicWave(...a) {
        const ctx = ensureReal();
        return ctx && typeof ctx.createPeriodicWave === 'function' ? ctx.createPeriodicWave(...a) : {};
      },
    };
    stubDestination.context = wrapper;

    const controller = {
      pauseAndRemember() {
        if (closed) return;
        if (real && real.state === 'running') {
          resumeOnWake = true;
        }
        clearIdle();
        activeSources.clear();
        if (real && real.state !== 'suspended' && real.state !== 'closed') {
          try { real.suspend().catch(() => {}); } catch {}
        }
      },
      resumeIfRemembered() {
        if (closed || !canOutputAudio() || !resumeOnWake) return;
        resumeOnWake = false;
        wrapper.resume();
      },
      clearResumeMemory() {
        resumeOnWake = false;
      },
      ensureRealIfPending() {
        if (!closed && canOutputAudio() && (pendingNodes.length > 0 || pendingGraphOps.length > 0 || pendingDecodes.length > 0)) {
          ensureReal();
        }
      },
      getCounts() {
        return {
          pendingNodes: pendingNodes.length,
          pendingGraphOps: pendingGraphOps.length,
          pendingDecodes: pendingDecodes.length,
        };
      },
      closeNow() { wrapper.close(); },
      hasReal() { return real !== null; },
    };
    contexts.add(controller);
    return wrapper;
  }

  if (OrigAudioContext) {
    function GuardedAudioContext(options) {
      return createGuardedContext(options);
    }
    GuardedAudioContext.prototype = OrigAudioContext.prototype;
    window.AudioContext = GuardedAudioContext;
    if (window.webkitAudioContext) window.webkitAudioContext = GuardedAudioContext;
  }

  if (origPlay) {
    window.HTMLMediaElement.prototype.play = function (...args) {
      mediaElements.add(this);
      if (!canOutputAudio()) {
        try { this.pause(); } catch {}
        return Promise.resolve();
      }
      return origPlay.apply(this, args);
    };
  }

  if (OrigAudio) {
    window.Audio = function (src) {
      const el = new OrigAudio(src);
      mediaElements.add(el);
      return el;
    };
    window.Audio.prototype = OrigAudio.prototype;
  }

  function closeAllMedia() {
    for (const ctrl of Array.from(contexts)) ctrl.closeNow();
    for (const el of mediaElements) {
      try { if (typeof el.pause === 'function') el.pause(); } catch {}
    }
  }

  if (origRaf && origCancelRaf) {
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== 'function') return 0;
      const id = nextRafId++;
      if (suspended) {
        deferredRafs.push({ id, cb });
        return id;
      }
      const realId = origRaf(ts => {
        activeRafMap.delete(id);
        if (suspended) {
          deferredRafs.push({ id, cb });
          return;
        }
        cb(ts);
      });
      activeRafMap.set(id, realId);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      const realId = activeRafMap.get(id);
      if (realId !== undefined) {
        activeRafMap.delete(id);
        origCancelRaf(realId);
        return;
      }
      const idx = deferredRafs.findIndex(item => item.id === id);
      if (idx >= 0) deferredRafs.splice(idx, 1);
    };
  }

  function propagateToFrames() {
    try {
      const frames = document.querySelectorAll('iframe');
      for (const frame of frames) {
        try {
          frame.contentWindow?.postMessage({ type: '__coo_phone_state', suspended, soundEnabled }, '*');
        } catch {}
      }
    } catch {}
  }

  function applyState(nextSuspended, nextSound) {
    const prevCanOutput = canOutputAudio();
    const nextSusp = !!nextSuspended;
    const nextSnd = isIconMode ? false : !!nextSound;
    suspended = nextSusp;
    soundEnabled = nextSnd;
    const nextCanOutput = canOutputAudio();

    if (!nextSnd) {
      for (const ctrl of contexts) ctrl.clearResumeMemory();
    }
    if (!nextCanOutput) {
      for (const ctrl of contexts) ctrl.pauseAndRemember();
      for (const el of mediaElements) {
        try { if (typeof el.pause === 'function') el.pause(); } catch {}
      }
    } else if (!prevCanOutput && nextCanOutput) {
      for (const ctrl of contexts) ctrl.ensureRealIfPending();
      for (const ctrl of contexts) ctrl.resumeIfRemembered();
    }

    if (!suspended && deferredRafs.length > 0 && origRaf) {
      const pending = deferredRafs.splice(0, deferredRafs.length);
      for (const item of pending) {
        const realId = origRaf(ts => {
          activeRafMap.delete(item.id);
          if (suspended) deferredRafs.push(item);
          else item.cb(ts);
        });
        activeRafMap.set(item.id, realId);
      }
    }
    propagateToFrames();
  }

  window.addEventListener('message', event => {
    if (event && event.data && event.data.type === '__coo_phone_state' && event.source === window.parent) {
      applyState(event.data.suspended, event.data.soundEnabled);
    }
  });

  window.__cooSetAudioSuspended = flag => applyState(!!flag, soundEnabled);
  if (typeof window.__cooSetSuspended !== 'function') {
    window.__cooSetSuspended = window.__cooSetAudioSuspended;
  }
  window.__cooSetSoundEnabled = flag => applyState(suspended, !!flag);
  window.__cooCloseAudio = closeAllMedia;
  window.__cooAudioGuardStats = () => {
    let pendingNodesCount = 0;
    let pendingGraphOpsCount = 0;
    let pendingDecodesCount = 0;
    for (const ctrl of contexts) {
      const counts = ctrl.getCounts();
      pendingNodesCount += counts.pendingNodes;
      pendingGraphOpsCount += counts.pendingGraphOps;
      pendingDecodesCount += counts.pendingDecodes;
    }
    return {
      suspended,
      soundEnabled,
      isIconMode,
      contextCount: contexts.size,
      activeRealContexts: Array.from(contexts).filter(c => c.hasReal()).length,
      pendingNodes: pendingNodesCount,
      pendingGraphOps: pendingGraphOpsCount,
      pendingDecodes: pendingDecodesCount,
      deferredRafs: deferredRafs.length,
    };
  };
})();
