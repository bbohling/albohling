// Detail-page navigation: arrow keys and horizontal swipes follow the previous/next links.
(() => {
  const prev = document.querySelector('a[rel="prev"]');
  const next = document.querySelector('a[rel="next"]');
  const go = (link) => link && location.assign(link.href);

  addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const t = e.target;
    if (t.isContentEditable || (t.closest && t.closest('input, textarea, select'))) return;
    if (e.key === 'ArrowLeft') go(prev);
    else if (e.key === 'ArrowRight') go(next);
  });

  let start = null;
  addEventListener(
    'touchstart',
    (e) => {
      const t = e.touches[0];
      const zoomed = window.visualViewport && visualViewport.scale > 1;
      // Ignore pinches, zoomed-in pans and swipes on the (horizontally scrollable) header menu.
      start =
        e.touches.length === 1 && !zoomed && !(e.target.closest && e.target.closest('header'))
          ? { x: t.clientX, y: t.clientY }
          : null;
    },
    { passive: true }
  );
  addEventListener(
    'touchend',
    (e) => {
      if (!start) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      start = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx > 0 ? prev : next);
    },
    { passive: true }
  );
  addEventListener('touchcancel', () => (start = null), { passive: true });
})();
