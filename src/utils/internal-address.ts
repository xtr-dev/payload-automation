import { BlockList, isIP } from 'node:net'

/**
 * Decides which network addresses the HTTP request step may connect to.
 *
 * Whoever may write a workflow chooses the URL the server calls. Without a
 * check that reaches everything the server itself can reach and the internet
 * cannot: services on localhost, hosts on the private network, and the
 * metadata service of a cloud provider (169.254.169.254), which hands out
 * the machine's credentials. So addresses that are not on the public
 * internet are refused unless the host allows them (the plugin option
 * `httpStep.allowInternalAddresses`).
 *
 * The check works on addresses, never on names: a public name can resolve
 * to an internal address. The caller therefore applies it to the address a
 * connection is actually made to (see http-client.ts).
 */

/** The plugin option: `true` allows every address, a list allows its entries. */
export type AllowInternalAddresses = boolean | string[] | undefined

/**
 * IPv4 ranges that are not on the public internet, as `[network, prefix
 * length, what it is]`. The description is used in the refusal message.
 */
const INTERNAL_IPV4: Array<[string, number, string]> = [
  ['0.0.0.0', 8, 'unspecified'],
  ['10.0.0.0', 8, 'private'],
  // Shared address space of carrier-grade NAT; some clouds put their
  // metadata service here (100.100.100.200).
  ['100.64.0.0', 10, 'shared (carrier-grade NAT)'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'reserved'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'reserved (benchmarking)'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'],
]

/** The same for IPv6. Addresses that embed an IPv4 address are handled in `describeInternalAddress`. */
const INTERNAL_IPV6: Array<[string, number, string]> = [
  ['::', 128, 'unspecified'],
  ['::1', 128, 'loopback'],
  // The local-use NAT64 prefix translates to addresses of the local network.
  ['64:ff9b:1::', 48, 'private (local NAT64)'],
  ['fc00::', 7, 'private (unique local)'],
  ['fe80::', 10, 'link-local'],
  ['fec0::', 10, 'private (site-local)'],
  ['ff00::', 8, 'multicast'],
]

const toBlockLists = (ranges: Array<[string, number, string]>, family: 'ipv4' | 'ipv6') =>
  ranges.map(([network, prefix, kind]) => {
    const list = new BlockList()
    list.addSubnet(network, prefix, family)
    return { kind, list }
  })

const ipv4Ranges = toBlockLists(INTERNAL_IPV4, 'ipv4')
const ipv6Ranges = toBlockLists(INTERNAL_IPV6, 'ipv6')

/** Removes the brackets of a URL's IPv6 host and the zone of a scoped address (`fe80::1%eth0`). */
export const bareAddress = (host: string): string => {
  const unbracketed = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const zone = unbracketed.indexOf('%')
  return zone === -1 ? unbracketed : unbracketed.slice(0, zone)
}

/** The 16 bytes of an IPv6 address, or undefined when `address` is not one. */
const ipv6Bytes = (address: string): number[] | undefined => {
  if (isIP(address) !== 6) {
    return undefined
  }
  let text = address
  // A dotted IPv4 tail (`::ffff:10.0.0.1`) is rewritten as two hex groups.
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const parts = tail.split('.').map(Number)
    const high = ((parts[0] << 8) | parts[1]).toString(16)
    const low = ((parts[2] << 8) | parts[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const [head, rest] = text.split('::') as [string, string | undefined]
  const headGroups = head ? head.split(':') : []
  const restGroups = rest ? rest.split(':') : []
  const groups = rest === undefined
    ? headGroups
    : [...headGroups, ...new Array<string>(8 - headGroups.length - restGroups.length).fill('0'), ...restGroups]
  if (groups.length !== 8) {
    return undefined
  }
  const bytes: number[] = []
  for (const group of groups) {
    const value = parseInt(group, 16)
    bytes.push(value >> 8, value & 0xff)
  }
  return bytes
}

/**
 * The IPv4 address an IPv6 address stands for, when it is one of the forms
 * that carry one: IPv4-mapped (`::ffff:a.b.c.d`), the older IPv4-compatible
 * form (`::a.b.c.d`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`). A
 * connection to such an address ends at the IPv4 address, so that is the
 * one to judge. `::` and `::1` are IPv6 addresses of their own, not
 * embedded IPv4.
 */
const embeddedIPv4 = (bytes: number[]): string | undefined => {
  const startsWith = (prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte)
  const zeros = (count: number) => new Array<number>(count).fill(0)
  const dotted = (offset: number) => bytes.slice(offset, offset + 4).join('.')
  if (startsWith([...zeros(10), 0xff, 0xff])) {
    return dotted(12)
  }
  if (startsWith(zeros(12)) && (bytes[12] !== 0 || bytes[13] !== 0 || bytes[14] !== 0 || bytes[15] > 1)) {
    return dotted(12)
  }
  if (startsWith([0x00, 0x64, 0xff, 0x9b, ...zeros(8)])) {
    return dotted(12)
  }
  if (startsWith([0x20, 0x02])) {
    return dotted(2)
  }
  return undefined
}

/**
 * Says what kind of internal address `address` is (`loopback`, `private`,
 * `link-local`, …), or returns undefined for an address on the public
 * internet. `address` is an IPv4 or IPv6 address as text; anything else is
 * reported as `not an IP address`, so a caller that only lets public
 * addresses through never lets an unreadable one pass.
 *
 * @internal Exported for the tests; no other module imports it.
 */
export const describeInternalAddress = (address: string): string | undefined => {
  const bare = bareAddress(address)
  if (isIP(bare) === 4) {
    return ipv4Ranges.find(({ list }) => list.check(bare, 'ipv4'))?.kind
  }
  const bytes = ipv6Bytes(bare)
  if (!bytes) {
    return 'not an IP address'
  }
  const embedded = embeddedIPv4(bytes)
  if (embedded !== undefined) {
    return describeInternalAddress(embedded)
  }
  return ipv6Ranges.find(({ list }) => list.check(bare, 'ipv6'))?.kind
}

/** What the step may connect to, compiled from the plugin option. */
export interface AddressPolicy {
  /**
   * Whether the host named this host name in the option. Such a name is
   * trusted whatever it resolves to; it is compared without regard to case
   * and without a trailing dot.
   */
  allowsHostName: (hostName: string) => boolean
  /**
   * Why a connection to `address` is refused (the kind of internal address
   * it is), or undefined when it is allowed.
   */
  refusal: (address: string) => string | undefined
}

const normalizeHostName = (hostName: string): string => hostName.toLowerCase().replace(/\.$/, '')

/**
 * Compiles the `httpStep.allowInternalAddresses` option. An entry of the
 * list is an IP address (`127.0.0.1`), a range in CIDR notation
 * (`10.20.0.0/16`, `fd00::/8`) or a host name (`localhost`,
 * `billing.internal`). Throws for an entry that is none of these, so a typo
 * shows when the config is built and not as a refused request later.
 */
export const createAddressPolicy = (option: AllowInternalAddresses): AddressPolicy => {
  if (option === true) {
    return { allowsHostName: () => true, refusal: () => undefined }
  }
  const allowed = new BlockList()
  const hostNames = new Set<string>()
  for (const entry of Array.isArray(option) ? option : []) {
    const invalid = () => new Error(
      `[payload-automation] httpStep.allowInternalAddresses: ${JSON.stringify(entry)} is not an IP address, ` +
      `a CIDR range (10.0.0.0/8) or a host name.`
    )
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw invalid()
    }
    const value = entry.trim()
    const slash = value.indexOf('/')
    if (slash !== -1) {
      const network = value.slice(0, slash)
      const prefix = Number(value.slice(slash + 1))
      const family = isIP(network)
      if (family === 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) {
        throw invalid()
      }
      allowed.addSubnet(network, prefix, family === 4 ? 'ipv4' : 'ipv6')
    } else if (isIP(value) !== 0) {
      allowed.addAddress(value, isIP(value) === 4 ? 'ipv4' : 'ipv6')
    } else if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/i.test(value)) {
      hostNames.add(normalizeHostName(value))
    } else {
      throw invalid()
    }
  }
  return {
    allowsHostName: (hostName) => hostNames.has(normalizeHostName(hostName)),
    refusal: (address) => {
      const kind = describeInternalAddress(address)
      if (kind === undefined) {
        return undefined
      }
      const bare = bareAddress(address)
      const family = isIP(bare)
      if (family !== 0 && allowed.check(bare, family === 4 ? 'ipv4' : 'ipv6')) {
        return undefined
      }
      // An entry written as IPv4 also covers the IPv6 forms that carry that
      // IPv4 address, since the connection ends at the same machine.
      const bytes = family === 6 ? ipv6Bytes(bare) : undefined
      const embedded = bytes ? embeddedIPv4(bytes) : undefined
      if (embedded !== undefined && allowed.check(embedded, 'ipv4')) {
        return undefined
      }
      return kind
    },
  }
}
