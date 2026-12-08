// A screenshot opens larger when it is clicked, tapped or given Enter: a modal dialog over a dimmed page (focus held
// inside, the page behind inert, focus back on the shot after). It shows the shot as it was taken, from media/full
// (twice the app's size, so sharp on any screen), at the app's own size where the window has room and as wide as the
// window where it does not, the dialog scrolling for the rest; if that file cannot load, the page's own copy stands in.
// A click, Escape or a scroll of the page closes it. A theme change while it is open swaps it with the page's shots
// (theme.js). Videos keep their own controls and do not open, nor does a shot already at full size (data-no-zoom).
;(() => {
  const shots = document.querySelectorAll('.shot img:not([data-no-zoom])')
  if (!shots.length) return
  const view = document.createElement('dialog')
  view.className = 'zoom'
  const big = document.createElement('img')
  view.append(big)
  document.body.append(view)
  let source = null

  /** A shot's file as taken: media/<name> is media/full/<name>. */
  const full = (src) => src.replace(/(^|\/)media\//, '$1media/full/')

  // The file as taken is twice the app's size: shown at half its width, the app's own. Shown only once loaded.
  big.addEventListener('load', () => {
    if (!source) return
    big.style.width = big.src.includes('/media/full/') ? `${big.naturalWidth / 2}px` : ''
    big.classList.add('ready')
  })
  /** A shot's file for the theme the page shows now (its src can lag a theme change until it loads). */
  const shown = (img) => img.dataset[document.documentElement.dataset.theme] ?? img.getAttribute('src')
  // The page's own copy stands in.
  big.addEventListener('error', () => {
    if (!source || !big.src.includes('/media/full/')) return
    big.src = shown(source)
  })

  function open(img) {
    source = img
    big.classList.remove('ready')
    big.alt = img.alt
    // theme.js points every img with a theme set at that theme's file: here, its full one.
    for (const t of ['dark', 'light']) {
      if (img.dataset[t]) big.dataset[t] = full(img.dataset[t])
      else delete big.dataset[t]
    }
    big.src = full(shown(img))
    view.setAttribute('aria-label', img.alt)
    view.showModal()
    view.scrollTo(0, 0)
  }
  function close() {
    if (!view.open) return
    view.close()
    source.focus({ preventScroll: true })
    source = null
    // Nothing left for theme.js to fetch while closed.
    big.removeAttribute('src')
    delete big.dataset.dark
    delete big.dataset.light
    big.classList.remove('ready')
  }

  for (const img of shots) {
    img.tabIndex = 0
    img.setAttribute('role', 'button')
    img.setAttribute('aria-haspopup', 'dialog')
    img.setAttribute('aria-label', `${img.alt}. Open larger`)
    img.addEventListener('click', () => open(img))
    img.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      open(img)
    })
  }
  view.addEventListener('click', close)
  view.addEventListener('cancel', (e) => {
    e.preventDefault()
    close()
  })
  window.addEventListener('scroll', close, { passive: true })
})()
