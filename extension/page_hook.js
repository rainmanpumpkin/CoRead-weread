// WeRead's canvas renderer supplies the user's selection through its Copy action.
// Intercept only a copy explicitly requested by the CoRead passage button.
let copyRequested = false

function reportSelection(text) {
  if (!copyRequested || typeof text !== 'string' || !text.trim()) return false
  copyRequested = false
  window.postMessage({ type: 'coread:selection', text }, location.origin)
  return true
}

const originalWrite = navigator.clipboard?.writeText?.bind(navigator.clipboard)
if (originalWrite) {
  navigator.clipboard.writeText = text => {
    return reportSelection(text) ? Promise.resolve() : originalWrite(text)
  }
}

// The canvas reader copies through a temporary, selected textarea.
const originalCommand = document.execCommand.bind(document)
document.execCommand = (command, ...args) => {
  if (copyRequested && String(command).toLowerCase() === 'copy') {
    const field = document.activeElement
    const text = field?.matches('textarea, input') && field.selectionStart !== null
      ? field.value.slice(field.selectionStart, field.selectionEnd)
      : document.getSelection()?.toString()
    if (reportSelection(text)) return true
  }
  return originalCommand(command, ...args)
}

window.addEventListener('coread:copy-selection', () => {
  const button = [...document.querySelectorAll('.reader_toolbar_itemContainer .wr_copy')]
    .find(element => element.getClientRects().length)
  if (!button) return
  copyRequested = true
  button.click()
  setTimeout(() => { copyRequested = false }, 300)
})
