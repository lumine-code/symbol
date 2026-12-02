const el = require("./element-builder");

const BADGE_TEXT_HASH_MAP = new Map();

function mixBlock(block) {
  block = Math.imul(block, 0xcc9e2d51);
  return Math.imul((block << 15) | (block >>> 17), 0x1b873593);
}

function getBadgeTextVariant(text) {
  if (BADGE_TEXT_HASH_MAP.has(text)) {
    return BADGE_TEXT_HASH_MAP.get(text);
  }

  // Keep the existing MurmurHash3 badge palette (see THIRD_PARTY_NOTICES).
  // The former "symbol" seed coerced to zero, and each UTF-16 code unit contributes its low byte.
  let hash = 0;
  let index = 0;
  for (; index + 4 <= text.length; index += 4) {
    const block =
      (text.charCodeAt(index) & 0xff) |
      ((text.charCodeAt(index + 1) & 0xff) << 8) |
      ((text.charCodeAt(index + 2) & 0xff) << 16) |
      ((text.charCodeAt(index + 3) & 0xff) << 24);
    hash ^= mixBlock(block);
    hash = Math.imul((hash << 13) | (hash >>> 19), 5) + 0xe6546b64;
  }

  let tail = 0;
  for (let shift = 0; index < text.length; index++, shift += 8) {
    tail |= (text.charCodeAt(index) & 0xff) << shift;
  }
  hash ^= mixBlock(tail) ^ text.length;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  const variant = ((hash ^ (hash >>> 16)) & 0xf).toString(16);
  BADGE_TEXT_HASH_MAP.set(text, variant);
  return variant;
}

/**
 * Return a DOM element for a badge for a given symbol tag name.
 *
 * @param   {String} text The text of the tag.
 * @param   {Object} options Options. Defaults to an empty object.
 * @param   {Boolean} options.variant Whether to add a class name for the badge's
 *   “variant.” If enabled, this will attempt to assign a different badge color
 *   for each kind of tag. Optional; defaults to `false`.
 * @returns {Element} An element for adding to an `lumine-select-view` entry.
 */
function badge(text, options = {}) {
  let { variant = false } = options;
  let classNames = `.badge.badge-info.badge-flexible.badge-symbol-tag`;
  if (variant) {
    let variantType = getBadgeTextVariant(text);
    classNames += `.symbol-badge-variant-${variantType}`;
  }
  return el(`span${classNames}`, text);
}

module.exports = {
  badge,
};
