// A screenshot opens larger, over a dimmed page, at up to the window's size. A click, a tap or Enter opens it as a
// modal dialog (focus held inside, the page behind inert, focus back on the shot after). Where the pointer can hover,
// resting it on a shot after moving there opens the same view without taking focus, and moving off both the view and
// the shot closes it; a shot it closed over opens again only once the pointer has left it. A click, Escape or a scroll
// closes it too. The large view follows a theme change (theme.js swaps it with the page's own shots). Videos keep
// their own controls and do not open.
;(() => {
  const shots = document.querySelectorAll('.shot img')
  if (!shots.length) return
  const view = document.createElement('dialog')
  view.className = 'zoom'
  const big = document.createElement('img')
  view.append(big)
  document.body.append(view)
  const hovers = window.matchMedia('(hover: hover) and (pointer: fine)')
  const HOVER_MS = 250
  let source = null
  let rest = null
  let timer = 0
  let pointer = { x: -1, y: -1 }
  let modal = false

  const inside = (el, { x, y }) => {
    const r = el.getBoundingClientRect()
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  }

  function open(img, asModal) {
    clearTimeout(timer)
    timer = 0
    if (view.open) view.close()
    source = img
    big.src = img.currentSrc || img.src
    big.alt = img.alt
    // The page's theme swap (theme.js) reaches the large view as it does the shot.
    for (const t of ['dark', 'light']) {
      if (img.dataset[t]) big.dataset[t] = img.dataset[t]
      else delete big.dataset[t]
    }
    // The frame keeps the shot's shape while the large file loads.
    for (const side of ['width', 'height']) {
      const value = img.getAttribute(side)
      if (value) big.setAttribute(side, value)
      else big.removeAttribute(side)
    }
    view.setAttribute('aria-label', img.alt)
    modal = asModal
    if (modal) view.showModal()
    else {
      // A hover is not a request for focus: whatever had it keeps it, and with nothing focused the view gives focus up.
      const had = document.activeElement
      view.show()
      if (had instanceof HTMLElement && had !== document.body) had.focus({ preventScroll: true })
      else view.blur()
    }
    requestAnimationFrame(() => view.open && view.classList.add('shown'))
  }
  function close() {
    if (!view.open) return
    clearTimeout(timer)
    timer = 0
    view.classList.remove('shown')
    view.close()
    if (modal) source.focus({ preventScroll: true })
    // Only a shot still under the pointer waits to be left before it opens again.
    rest = inside(source, pointer) ? source : null
    source = null
  }

  for (const img of shots) {
    img.tabIndex = 0
    img.setAttribute('role', 'button')
    img.setAttribute('aria-haspopup', 'dialog')
    img.setAttribute('aria-label', `${img.alt}. Open larger`)
    // Resting after moving onto a shot opens it; a shot that scrolls under a still pointer does not.
    img.addEventListener('mousemove', () => {
      if (!hovers.matches || rest === img || view.open || timer) return
      timer = setTimeout(() => open(img, false), HOVER_MS)
    })
    img.addEventListener('mouseleave', () => {
      clearTimeout(timer)
      timer = 0
      if (rest === img) rest = null
    })
    img.addEventListener('click', () => open(img, true))
    img.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      open(img, true)
    })
  }
  document.addEventListener('mousemove', (e) => {
    pointer = { x: e.clientX, y: e.clientY }
    if (view.open && !modal && hovers.matches && !inside(big, pointer) && !inside(source, pointer)) close()
  })
  view.addEventListener('click', close)
  view.addEventListener('cancel', (e) => {
    e.preventDefault()
    close()
  })
  document.addEventListener('keydown', (e) => e.key === 'Escape' && close())
  window.addEventListener('scroll', close, { passive: true })
})()
