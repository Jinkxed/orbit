import { memo } from 'react'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import styles from './HomeSky.module.css'

/** Scatter a repeatable sky once. One path per brightness keeps hundreds of stars out of the DOM. */
function stars(count: number, seed: number) {
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  return Array.from({ length: count }, () => `M${Math.floor(random() * 1400)} ${Math.floor(random() * 840)}h.01`).join('')
}

const starfield = (
  <svg className={styles.stars} viewBox="0 0 1400 840" preserveAspectRatio="none" stroke="currentColor" strokeLinecap="round">
    <path d={stars(420, 13)} vectorEffect="non-scaling-stroke" opacity=".45" />
    <path d={stars(140, 39)} vectorEffect="non-scaling-stroke" strokeWidth="1.5" opacity=".7" />
    <path d={stars(50, 73)} vectorEffect="non-scaling-stroke" strokeWidth="2" />
    <path fill="currentColor" stroke="none" d="
      M135 302l1-4 1 4 4 1-4 1-1 4-1-4-4-1z
      M985 460l1-6 1 6 5 1-5 1-1 6-1-6-5-1z
      M1123 369l1-4 1 4 4 1-4 1-1 4-1-4-4-1z
      M376 633l1-5 1 5 4 1-4 1-1 5-1-5-4-1z" />
  </svg>
)

/** Draw annular bands in perspective. Only the far half passes behind the opaque globe. */
function Rings({ near = false }: { near?: boolean }) {
  return (
    <svg className={styles.rings} viewBox="-100 -25 200 50" fill="currentColor">
      <g transform={near ? 'scale(1 -1)' : undefined}>
        <path d="M-99 0a99 23 0 0 1 198 0h-2a97 22.5 0 0 0-194 0Z" />
        <path d="M-95 0a95 22 0 0 1 190 0h-9a86 20 0 0 0-172 0Z" opacity=".65" />
        <path d="M-81 0a81 18.8 0 0 1 162 0h-14a67 15.5 0 0 0-134 0Z" />
        <path d="M-66 0a66 15.3 0 0 1 132 0h-7a59 13.7 0 0 0-118 0Z" opacity=".35" />
      </g>
    </svg>
  )
}

/** A single backdrop behind the Home scroller, independent of card updates. */
export const HomeSky = memo(function HomeSky() {
  const visible = useDocumentVisible()
  const covered = useCovered()
  return (
    <div className={styles.sky} aria-hidden="true" data-paused={!visible || covered}>
      {starfield}
      <div className={styles.meteor} />
      <div className={styles.comet} />
      <div className={styles.sun} />
      <div className={styles.system}>
        <div className={styles.inner}>
          <div className={styles.world}><div className={styles.globe} /></div>
        </div>
        <div className={styles.middle}>
          <div className={styles.world}>
            <Rings />
            <div className={styles.globe} />
            <Rings near />
          </div>
        </div>
        <div className={styles.outer}>
          <div className={styles.world}><div className={styles.globe} /></div>
        </div>
      </div>
    </div>
  )
})
