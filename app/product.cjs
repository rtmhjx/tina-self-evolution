/** One release identity for the shell, the Core, signed updates and the installer.
 * Read it from the packaged manifest, never from a server or a runtime preference.
 * Existing installations keep the ports in their own configuration. */
const editions = new Map([
  ['tina-self-evolution', ['Tina Self Evolution', 0]],
  ['tina-learning', ['Tina Learning', 100]],
  // The +200 range would give the peer listener CooDock's TTS endpoint (8011).
  ['tina-personal', ['Tina Personal', 300]],
]);
const products = Object.freeze([...editions.keys()]);

function productOf({ name: slug, productName: label }) {
  const edition = editions.get(slug);
  if (!edition || edition[0] !== label) throw new Error('Unknown or inconsistent Tina product in package.json');
  const offset = edition[1];
  return Object.freeze({
    slug, label, appId: `io.github.rtmhjx.${slug}`, base: offset === 0,
    port: 17788 + offset, petPort: 7797 + offset, mobilePort: 7801 + offset, peerPort: 7811 + offset,
  });
}

module.exports = Object.freeze({ ...productOf(require('../package.json')), products, productOf });
