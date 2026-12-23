// Phone-local controls. The page owns the conversation queue; closing one
// bubble must use its lifecycle so a later message can reuse the same element.
(() => {
  if (location.search.includes('&icon=1') || window.__cooBubbleClose) return;
  window.__cooBubbleClose = true;

  const style = document.createElement('style');
  style.textContent = `
    .bubble.coo-can-close { min-width: 80px !important; }
    .coo-bubble-controls {
      position: sticky; bottom: -1px; display: flex; justify-content: space-between;
      gap: 10px; margin: 4px -4px -4px; z-index: 2;
    }
    .coo-bubble-close {
      display: flex; align-items: center; justify-content: center;
      width: 32px; height: 32px; padding: 0; border-radius: 50%;
      font: 600 22px/1 system-ui, sans-serif; color: #fff;
      background: rgba(18,18,22,.62); border: 1px solid rgba(255,255,255,.28);
      pointer-events: auto; cursor: pointer; -webkit-tap-highlight-color: transparent;
    }
  `;
  document.head.appendChild(style);

  function closeOne(el) {
    if (el === bubble) {
      if (item?.kind === 'ask') dismissAsk();
      else if (item?.kind === 'dialog') settleDialog(item, { closed: true });
      else closeBubble();
      return;
    }
    const line = lines.find(value => value.el === el);
    if (line) fadeLine(line);
  }

  function attachControls() {
    for (const el of document.querySelectorAll('.bubble:not(.status):not(.fading):not([hidden])')) {
      if (getComputedStyle(el).display === 'none' || el.querySelector(':scope > .coo-bubble-controls')) continue;
      el.classList.add('coo-can-close');
      const controls = document.createElement('div');
      controls.className = 'coo-bubble-controls';
      for (const side of ['left', 'right']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'coo-bubble-close ' + side;
        button.textContent = '×';
        button.setAttribute('aria-label', '关闭当前气泡');
        button.addEventListener('click', event => {
          event.preventDefault(); event.stopPropagation();
          closeOne(el);
        });
        controls.appendChild(button);
      }
      el.appendChild(controls);
    }
  }

  let bubbleSuspended = false;
  let pollTimer = 0;
  let observer = null;

  function ensurePolling() {
    if (bubbleSuspended || pollTimer) return;
    pollTimer = setInterval(attachControls, 1000);
  }

  function ensureObserver() {
    if (observer || typeof MutationObserver !== 'function' || !document.body) return;
    observer = new MutationObserver(() => {
      if (!bubbleSuspended) attachControls();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'class', 'style'],
    });
  }

  window.__cooSetBubbleSuspended = flag => {
    bubbleSuspended = !!flag;
    if (bubbleSuspended) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
    } else {
      attachControls();
      ensureObserver();
      ensurePolling();
    }
  };

  attachControls();
  ensureObserver();
  ensurePolling();
})();
