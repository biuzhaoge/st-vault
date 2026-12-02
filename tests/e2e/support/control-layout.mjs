/** Measure the visible group rather than a flex item's full text box. */
export function controlInsets(button) {
  const box = button.getBoundingClientRect();
  const parts = [];
  for (const child of button.childNodes) {
    if (child.nodeType === Node.TEXT_NODE && !child.textContent.trim()) continue;
    if (child.nodeType === Node.ELEMENT_NODE) {
      const style = getComputedStyle(child);
      if (style.display === 'none' || style.position === 'absolute') continue;
      if (
        child.matches('svg, .unread-badge') ||
        child.children.length ||
        !child.textContent.trim()
      ) {
        parts.push(child.getBoundingClientRect());
        continue;
      }
    }
    const range = document.createRange();
    range.selectNodeContents(child);
    parts.push(range.getBoundingClientRect());
  }
  return {
    start: Math.min(...parts.map((rect) => rect.left)) - box.left,
    end: box.right - Math.max(...parts.map((rect) => rect.right)),
    height: box.height,
  };
}
