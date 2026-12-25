#!/usr/bin/env node
/**
 * Read-only nameserver propagation watcher for hrlance.in.
 *
 * Checks the parent `.in` TLD authoritative nameserver with NO recursion (so
 * recursive resolver cache TTLs never hide a registrar change) and checks public
 * mail records (MX) on 1.1.1.1. Makes zero AWS calls and zero changes.
 *
 * Usage:
 *   node tools/domain-cutover/watch-ns.mjs            # poll until Route 53 delegated (max 30 min)
 *   node tools/domain-cutover/watch-ns.mjs --once     # one read-only check
 *   node tools/domain-cutover/watch-ns.mjs --max-min 60
 */
import dns from 'node:dns/promises';
import { queryDelegationNsAtParents } from './dns-delegation.mjs';

const EXPECTED_ROUTE53_NS = [
  'ns-1302.awsdns-34.org',
  'ns-18.awsdns-02.com',
  'ns-1985.awsdns-56.co.uk',
  'ns-710.awsdns-24.net',
].sort();

const ONCE = process.argv.includes('--once');
const maxIdx = process.argv.indexOf('--max-min');
const MAX_MIN = maxIdx >= 0 ? Number(process.argv[maxIdx + 1]) : 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tldDelegationNs() {
  const r = await queryDelegationNsAtParents('hrlance.in');
  return { tldIp: (r.tldServersQueried || []).join(','), ns: r.ns || [] };
}

async function main() {
  const deadline = Date.now() + MAX_MIN * 60 * 1000;
  for (let attempt = 0; ; attempt++) {
    const tld = await tldDelegationNs().catch((e) => ({ tldIp: '?', ns: [], rawError: String(e.message || e) }));
    const expectedSet = new Set(EXPECTED_ROUTE53_NS);
    const delegated = tld.ns.length >= 3 && tld.ns.every((n) => expectedSet.has(n));
    let mxCount = null;
    try {
      const r = new dns.Resolver({ timeout: 5000, tries: 2 });
      r.setServers(['1.1.1.1']);
      const mx = await r.resolveMx('hrlance.in');
      mxCount = mx.length;
    } catch { mxCount = null; }
    console.log(JSON.stringify({ time: new Date().toISOString(), tldServer: tld.tldIp, currentNs: tld.ns, delegatedToRoute53: delegated, publicMxCountOn1111: mxCount, expectedRoute53Ns: EXPECTED_ROUTE53_NS }));
    if (delegated) { process.exit(0); }
    if (ONCE || Date.now() >= deadline) { process.exit(2); }
    await sleep(20000);
  }
}
main().catch((e) => { console.error('watch-ns error:', e.message); process.exit(1); });
