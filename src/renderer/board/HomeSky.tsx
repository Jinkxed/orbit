import { memo } from 'react'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import styles from './HomeSky.module.css'

/** A single backdrop behind the Home scroller, independent of card updates. */
export const HomeSky = memo(function HomeSky() {
  const visible = useDocumentVisible()
  const covered = useCovered()
  return (
    <div className={styles.sky} aria-hidden="true" data-paused={!visible || covered}>
      <div className={styles.system}>
        <div className={styles.inner}><span /></div>
        <div className={styles.middle}><span /></div>
        <div className={styles.outer}><span /></div>
      </div>
    </div>
  )
})
