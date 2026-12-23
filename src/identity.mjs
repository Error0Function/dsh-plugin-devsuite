/** Return whether a configuration name is the package root or a real package subpath. */
export function packageMember(name, packageName) {
  return typeof name === 'string' && typeof packageName === 'string' &&
    (name === packageName || (name.startsWith(`${packageName}/`) && name.length > packageName.length + 1))
}
