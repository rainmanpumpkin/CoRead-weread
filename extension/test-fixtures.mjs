export function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

export function event(details = {}) {
  return { preventDefault() {}, stopPropagation() {}, ...details }
}

export function fixtureDocument() {
  const elements = new Map()
  const document = {}
  function createElement(tag) {
    const attributes = new Map()
    const classes = new Set()
    let text = ''
    const node = {
      tag, children: [], hidden: true, value: '',
      classList: { add: value => classes.add(value), remove: value => classes.delete(value),
        toggle(value, on = !classes.has(value)) { if (on) classes.add(value); else classes.delete(value) } },
      get firstElementChild() { return this.children[0] || null },
      get nextElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] || null },
      get isConnected() { return this === document.body || Boolean(this.parent?.isConnected) },
      get textContent() { return text + this.children.map(child => child.textContent).join('') },
      set textContent(value) { this.replaceChildren(); text = value },
      addEventListener(type, callback) { this[type] = callback },
      setAttribute(name, value) { attributes.set(name, value) },
      removeAttribute(name) { attributes.delete(name) },
      getAttribute(name) { return attributes.get(name) },
      focus() { document.activeElement = this },
      scrollIntoView() {},
      querySelectorAll(selector) { return this.children.flatMap(child => [
        ...(child.tag === selector ? [child] : []), ...child.querySelectorAll(selector),
      ]) },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null },
      contains(other) { return this === other || this.children.some(child => child.contains(other)) },
      remove() {
        if (!this.parent) return
        if (this.contains(document.activeElement)) document.activeElement = document.body
        const siblings = this.parent.children
        siblings.splice(siblings.indexOf(this), 1)
        this.parent = null
      },
      insertBefore(child, next) {
        if (child === next) return
        child.remove()
        this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child)
        child.parent = this
      },
      appendChild(child) { this.insertBefore(child, null); return child },
      append(...children) {
        for (const child of children) this.insertBefore(typeof child === 'string' ? Object.assign(createElement('#text'), { textContent: child }) : child, null)
      },
      replaceChildren(...children) {
        for (const child of [...this.children]) child.remove()
        text = ''
        this.append(...children)
      },
    }
    return node
  }
  document.body = createElement('body')
  document.activeElement = document.body
  document.createElement = createElement
  document.getElementById = id => {
    if (!elements.has(id)) {
      const element = createElement(id)
      document.body.append(element)
      elements.set(id, element)
    }
    return elements.get(id)
  }
  return document
}
