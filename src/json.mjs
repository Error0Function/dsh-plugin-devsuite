import { isDeepStrictEqual } from 'node:util'

// Before a CLI is selected, check that evidence survives the JSON file boundary.
export function isJsonValue(value) {
  try {
    const json = JSON.stringify(value, (_, item) => {
      if (item && typeof item === 'object') {
        const array = Array.isArray(item)
        const proto = Object.getPrototypeOf(item)
        if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new TypeError('Non-JSON object')
        const keys = array ? item.length + 1 : Object.keys(item).length
        if (Reflect.ownKeys(item).length !== keys) throw new TypeError('Lossy JSON properties')
      }
      return item
    })
    return json !== undefined && isDeepStrictEqual(JSON.parse(json), value, { skipPrototype: true })
  } catch {
    return false
  }
}
