// Only one Core runs per worker process. Its session's monotonically increasing
// round is shared by the provider and tool dispatcher, unlike RunPhase.round.
const sameAssignment = (a, b) => a && b && a.taskId === b.taskId
  && a.assignmentRev === b.assignmentRev && a.epoch === b.epoch && a.hop === b.hop;

function containsDelivery(item, text) {
  return item?.type === 'message' && item.role === 'user' && Array.isArray(item.content)
    && item.content.some(p => p.type === 'input_text' && typeof p.text === 'string' && p.text.includes(text));
}

export function assignmentBinding(currentAnchors) {
  let delivery, turn, peer;
  let lastRound = 0;

  // Called synchronously before the provider can stream an eager tool call.
  // A replayed user string, a synthetic head or a compacted-away frame is
  // insufficient. Check the actual Core message ID and full delivered event.
  function begin(request, options) {
    if (options?.role !== 'main' || options.diagnostic) return;
    const { round, sess } = currentAnchors();
    // An ambiguous second main request in one Core round cannot inherit it.
    if (round < lastRound) return;
    turn = undefined;
    if (sess !== 'main' || !Number.isSafeInteger(round) || round === lastRound) return;
    lastRound = round;
    if (!delivery || !Array.isArray(options.context) || !Array.isArray(request.input)
      || request.input.length !== options.context.length) return;
    const { messageId, text, assignment } = delivery;
    const index = options.context.findLastIndex(r => r.item.id === messageId && !r.context?.head);
    const item = request.input[index];
    // Providers may render either representation. Neither may omit the event.
    if (index < 0 || item?.id !== messageId || !containsDelivery(item, text)
      || !containsDelivery(options.context[index].item, text)) return;
    // The store may corroborate the delivered generation, never choose one.
    // Reserve a snapshot, including the retry slot for an uncertain callback.
    const task = peer.store?.activeTask();
    if (!sameAssignment(assignment, task)) return;
    turn = {
      assignment, round, signal: options.signal, calls: new Map(),
      next: task.pendingReportRetry?.seq ?? task.reportSeq + 1,
    };
  }

  function reportFenceForCall({ role, round, callId }) {
    const anchors = currentAnchors();
    if (!turn || turn.signal?.aborted || !callId || role !== 'main' || role !== anchors.sess
      || round !== turn.round || round !== anchors.round || callId !== anchors.call) return null;
    // Reading the active worker here would wrongly retarget a late reply.
    if (!turn.calls.has(callId)) {
      turn.calls.set(callId, Object.freeze({ ...turn.assignment, reportSeq: turn.next }));
    }
    return turn.calls.get(callId);
  }

  function attach(world, records) {
    peer = world;
    const settled = world.onEventsSettled.bind(world);
    world.onEventsSettled = (events, outcome) => {
      settled(events, outcome);
      if (outcome !== 'delivered') return;
      const event = events.findLast(e => e.source === world.id && e.origin === 'internal');
      if (!event) return;
      turn = delivery = undefined;
      if (!['peer.dispatch', 'peer.steer'].includes(event.type) || !event.meta || !event.text) return;
      // Core appends the user message immediately before onEventsSettled.
      // Internal events may share it with other events. Never parse prose
      // as assignment metadata or bind by matching the task ID alone.
      const message = records().findLast(r => r.item.type === 'message' && r.item.role === 'user');
      if (!message?.item.id || !containsDelivery(message.item, event.text)) return;
      const { taskId, assignmentRev, epoch, hop } = event.meta;
      delivery = {
        messageId: message.item.id, text: event.text,
        assignment: Object.freeze({ taskId, assignmentRev, epoch, hop }),
      };
    };

    // Core serializes calls even during streaming. Advance within one response
    // only for this invocation's confirmed receipt, never for an HTTP report,
    // a failed artifact check or a callback completing after a newer request.
    const tools = world.tools.bind(world);
    world.tools = () => tools().map(tool => tool.name !== 'peer_report' ? tool : {
      ...tool,
      async handler(args, context) {
        const owner = turn;
        const result = await tool.handler(args, context);
        if (owner && owner === turn && typeof result === 'string') {
          const receipt = JSON.parse(result);
          const issued = owner.calls.get(context?.callId);
          if (receipt.ok && sameAssignment(issued, receipt) && issued.reportSeq === receipt.reportSeq) {
            owner.next = Math.max(owner.next, receipt.reportSeq + 1);
          }
        }
        return result;
      },
    });
  }

  function observe(client) {
    const respond = client.respond.bind(client);
    client.respond = (request, options) => {
      begin(request, options);
      return respond(request, options);
    };
  }

  return { attach, observe, reportFenceForCall };
}
