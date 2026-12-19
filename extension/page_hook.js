// WeRead's canvas renderer supplies the user's selection through its Copy action.
// Intercept only a copy explicitly requested by the CoRead passage button.
let copyRequest

function reportSelection(text) {
  if (!copyRequest || typeof text !== 'string' || !text.trim()) return false
  const requestId = copyRequest
  copyRequest = undefined
  window.postMessage({ type: 'coread:selection', requestId, text }, location.origin)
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
  if (copyRequest && String(command).toLowerCase() === 'copy') {
    const field = document.activeElement
    const text = field?.matches('textarea, input') && field.selectionStart !== null
      ? field.value.slice(field.selectionStart, field.selectionEnd)
      : document.getSelection()?.toString()
    if (reportSelection(text)) return true
  }
  return originalCommand(command, ...args)
}

window.addEventListener('coread:copy-selection', event => {
  if (typeof event.detail !== 'string' || copyRequest) return
  const button = [...document.querySelectorAll('.reader_toolbar_itemContainer .wr_copy')]
    .find(element => element.getClientRects().length)
  if (!button) return
  // Only intercept Copy during our own click. The async clipboard API can
  // return a promise; the actual writeText call still has to originate here.
  copyRequest = event.detail
  try { button.click() } finally { copyRequest = undefined }
})
