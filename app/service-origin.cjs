/** Pin one origin. Only a loopback service may use HTTP. */
function serviceOrigin(raw) {
  if (typeof raw !== 'string') return;
  const url = URL.parse(raw);
  if (!url || (raw !== url.origin && raw !== url.origin + '/')) return;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) return;
  return url.origin;
}

module.exports = { serviceOrigin };
