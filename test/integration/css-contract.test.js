const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { badge } = require("../../lib/util");

describe("Symbol category badge colors", () => {
  it("keeps the existing palette for category names and UTF-16 labels", () => {
    const examples = [
      ["", "0"],
      ["fn", "8"],
      ["tag", "b"],
      ["type", "3"],
      ["class", "e"],
      ["method", "c"],
      ["parameter", "c"],
      ["Żółć", "2"],
      ["🧪", "c"],
      ["x\uD800y", "2"],
      ["\u0100", "7"],
      ["\0", "7"],
    ];
    for (const [label, variant] of examples) {
      assert.equal(
        badge(label, { variant: true }).classList.contains(`symbol-badge-variant-${variant}`),
        true,
        JSON.stringify(label),
      );
    }
    assert.equal(badge("class").classList.contains("symbol-badge-variant-e"), false);
  });
});

function rgb(color) {
  const context = document.createElement("canvas").getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
}

function luminance(channels) {
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

describe("Symbol category badge CSS roles", () => {
  let stylesheet, container;
  beforeEach(() => {
    stylesheet = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../../styles/main.css"), "utf8"),
      { priority: 1000 },
    );
    container = document.createElement("div");
    container.style.setProperty("--ui-site-color-2", "hsl(0, 70%, 50%)");
    container.style.setProperty("--background-color-info", "rgb(255, 255, 255)");
    container.style.setProperty("--text-color-on-info", "rgb(255, 255, 255)");
    for (const variant of "0123456789abcdef") {
      const badge = document.createElement("span");
      badge.className = `badge badge-info badge-symbol-tag symbol-badge-variant-${variant}`;
      badge.textContent = "Category";
      container.appendChild(badge);
    }
    globalThis.attachToDOM(container);
  });
  afterEach(() => stylesheet.dispose());

  it("keeps ordinary badge colors for unrelated classes containing a variant name", () => {
    const tag = badge("class");
    container.appendChild(tag);
    tag.style.setProperty("--symbol-badge-background-color", "rgb(20, 40, 60)");
    const colors = () => {
      const style = getComputedStyle(tag);
      return [style.backgroundColor, style.color];
    };
    const ordinary = colors();
    tag.classList.add("symbol-badge-variant-e-extra", "other-symbol-badge-variant-f");
    assert.deepEqual(colors(), ordinary);
    tag.classList.add("symbol-badge-variant-e");
    assert.deepEqual(rgb(colors()[0]), [20, 40, 60]);
    tag.classList.remove("symbol-badge-variant-e");
    assert.deepEqual(colors(), ordinary);
  });

  it("keeps sixteen distinct category hues with readable text on every final background", () => {
    const backgrounds = new Set();
    for (const badge of container.children) {
      const style = getComputedStyle(badge);
      const background = rgb(style.backgroundColor);
      const foreground = rgb(style.color);
      backgrounds.add(background.join(","));
      const bright = Math.max(luminance(background), luminance(foreground));
      const dark = Math.min(luminance(background), luminance(foreground));
      assert.ok((bright + 0.05) / (dark + 0.05) >= 4.5);
    }
    assert.equal(backgrounds.size, 16);
  });
});
