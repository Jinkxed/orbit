// The site's light and dark: the visitor's choice (kept in localStorage) else their system's. The page's <head> sets
// data-theme before first paint (see the inline script there); this file wires the toggle and points every themed image
// and video at the set that matches. Without script, a still's <picture> follows the system theme on its own. A video
// and its poster load only once it nears the viewport, it plays only while on screen (never on its own for a visitor
// who asked for less motion), and a pause or play the visitor makes with its controls is theirs to keep.
;(() => {
  const root = document.documentElement
  const KEY = 'orbit-site-theme'
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const still = window.matchMedia('(prefers-reduced-motion: reduce)')

  // A play or pause Orbit makes is marked with the event it expects, which the event then consumes; any other play or
  // pause (a pause pressed while Orbit's play is still starting, say) is the visitor's.
  const ours = (video, act) => {
    video.dataset.ours = act
    if (act === 'play') video.play().catch(() => delete video.dataset.ours)
    else if (video.paused) delete video.dataset.ours
    else video.pause()
  }
  const chooser = (video) => (e) => {
    if (video.dataset.ours === e.type) delete video.dataset.ours
    else video.dataset.chosen = e.type
  }

  /** Points a video at the theme's recording and poster; one playing now carries on in the new theme, a paused one stays paused. */
  function load(video, t) {
    const src = video.dataset[t]
    if (video.getAttribute('src') === src) return
    const playing = video.hasAttribute('src') && !video.paused
    video.setAttribute('poster', video.dataset[`${t}Poster`])
    video.setAttribute('src', src)
    if (playing) ours(video, 'play')
  }

  function apply(t) {
    root.dataset.theme = t
    for (const img of document.querySelectorAll('img[data-dark]')) {
      // The site's choice outranks the system's: the <picture>'s system-theme source goes once the script runs.
      for (const source of img.parentElement.querySelectorAll('source')) source.remove()
      const src = img.dataset[t]
      if (img.getAttribute('src') !== src) img.setAttribute('src', src)
    }
    for (const video of document.querySelectorAll('video[data-near="1"]')) load(video, t)
  }

  const near = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue
      target.dataset.near = '1'
      load(target, root.dataset.theme)
      near.unobserve(target)
    }
  }, { rootMargin: '800px 0px' })
  const seen = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      // On screen it plays on its own unless the visitor paused it, or asked for less motion and has not pressed play.
      const chosen = target.dataset.chosen
      const play = isIntersecting && (chosen === 'play' || (chosen !== 'pause' && !still.matches))
      // On screen before the nearness check named its source (its callback can run second): name it now.
      if (play && !target.hasAttribute('src')) {
        target.dataset.near = '1'
        near.unobserve(target)
        load(target, root.dataset.theme)
      }
      ours(target, play ? 'play' : 'pause')
    }
  }, { threshold: 0.35 })

  // Deferred, so the page is parsed by now; the <head> script has set data-theme.
  apply(root.dataset.theme)
  for (const video of document.querySelectorAll('video')) {
    // One already in or near view (the hero) gets its poster and source now, not after the observer's first callback.
    if (video.getBoundingClientRect().top < window.innerHeight + 800) {
      video.dataset.near = '1'
      load(video, root.dataset.theme)
    } else near.observe(video)
    seen.observe(video)
    video.addEventListener('pause', chooser(video))
    video.addEventListener('play', chooser(video))
  }
  for (const button of document.querySelectorAll('.theme-toggle')) {
    button.addEventListener('click', () => {
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark'
      try {
        localStorage.setItem(KEY, next)
      } catch {}
      apply(next)
    })
  }

  // Following the system until the visitor picks: a change there applies at once.
  system.addEventListener('change', (e) => {
    let picked = null
    try {
      picked = localStorage.getItem(KEY)
    } catch {}
    if (picked !== 'dark' && picked !== 'light') apply(e.matches ? 'dark' : 'light')
  })
})()
