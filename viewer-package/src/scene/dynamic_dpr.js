// Dynamic pixel-ratio scaling while orbiting/zooming in Preview so high-DPR displays drop fillrate during interaction.
export function createDynamicDpr(renderer, orbit, { canvasModeRef, getSize, invalidate, restoreDelayMs = 180 }) {
  const fullPixelRatio = () => Math.min(window.devicePixelRatio || 1, 2)
  let activePixelRatio = fullPixelRatio()
  let timer = 0

  const setRatio = (ratio) => {
    if (ratio === activePixelRatio) return
    activePixelRatio = ratio
    const { w, h } = getSize()
    renderer.setPixelRatio(ratio)
    renderer.setSize(w, h, false)
  }

  const restore = () => {
    clearTimeout(timer)
    timer = 0
    setRatio(fullPixelRatio())
    invalidate()
  }

  const lowerWhileMoving = () => {
    if (canvasModeRef.current !== 'preview') return
    if (fullPixelRatio() <= 1) return
    setRatio(1)
    clearTimeout(timer)
    timer = setTimeout(restore, restoreDelayMs)
  }

  const onChange = () => { lowerWhileMoving(); invalidate() }
  orbit.addEventListener('start', lowerWhileMoving)
  orbit.addEventListener('end', restore)
  orbit.addEventListener('change', onChange)

  return {
    sync: () => {
      activePixelRatio = fullPixelRatio()
      renderer.setPixelRatio(activePixelRatio)
    },
    dispose: () => {
      clearTimeout(timer)
      orbit.removeEventListener('start', lowerWhileMoving)
      orbit.removeEventListener('end', restore)
      orbit.removeEventListener('change', onChange)
    },
  }
}
