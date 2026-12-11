import { describe, expect, it } from 'vitest'

import { createAddressPolicy, describeInternalAddress } from '../src/utils/internal-address.js'

describe('describeInternalAddress', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'link-local'],
    ['100.100.100.200', 'shared (carrier-grade NAT)'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'reserved'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'link-local'],
    ['fd12:3456::1', 'private (unique local)'],
    ['ff02::1', 'multicast'],
    ['[::1]', 'loopback'],
    // IPv6 forms that carry an IPv4 address are judged by that address.
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:169.254.169.254', 'link-local'],
    ['::ffff:a9fe:a9fe', 'link-local'],
    ['::10.0.0.1', 'private'],
    ['64:ff9b::10.0.0.1', 'private'],
    ['64:ff9b::a9fe:a9fe', 'link-local'],
    ['2002:7f00:1::1', 'loopback'],
    ['2002:c0a8:101::', 'private'],
    ['not-an-address', 'not an IP address'],
  ])('reports %s as %s', (address, kind) => {
    expect(describeInternalAddress(address)).toBe(kind)
  })

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '169.253.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    '2002:808:808::1',
  ])('lets the public address %s through', (address) => {
    expect(describeInternalAddress(address)).toBeUndefined()
  })
})

describe('createAddressPolicy', () => {
  it('refuses internal addresses and names no host without the option', () => {
    const policy = createAddressPolicy(undefined)
    expect(policy.refusal('127.0.0.1')).toBe('loopback')
    expect(policy.refusal('8.8.8.8')).toBeUndefined()
    expect(policy.allowsHostName('localhost')).toBe(false)
  })

  it('allows everything with true', () => {
    const policy = createAddressPolicy(true)
    expect(policy.refusal('169.254.169.254')).toBeUndefined()
    expect(policy.allowsHostName('anything.internal')).toBe(true)
  })

  it('allows the listed addresses, ranges and host names only', () => {
    const policy = createAddressPolicy(['127.0.0.1', '10.20.0.0/16', 'fd00::/8', 'Billing.Internal'])
    expect(policy.refusal('127.0.0.1')).toBeUndefined()
    expect(policy.refusal('127.0.0.2')).toBe('loopback')
    expect(policy.refusal('10.20.30.40')).toBeUndefined()
    expect(policy.refusal('10.21.0.1')).toBe('private')
    expect(policy.refusal('fd12::1')).toBeUndefined()
    expect(policy.refusal('fe80::1')).toBe('link-local')
    // The IPv6 spelling of an allowed IPv4 address is the same machine.
    expect(policy.refusal('::ffff:127.0.0.1')).toBeUndefined()
    expect(policy.refusal('::ffff:127.0.0.2')).toBe('loopback')
    expect(policy.allowsHostName('billing.internal.')).toBe(true)
    expect(policy.allowsHostName('other.internal')).toBe(false)
  })

  it.each([['10.0.0.0/33'], ['10.0.0.0/x'], ['not a host'], [''], ['http://localhost']])(
    'rejects the entry %j when the option is read',
    (entry) => {
      expect(() => createAddressPolicy([entry])).toThrow(/allowInternalAddresses/)
    }
  )
})
