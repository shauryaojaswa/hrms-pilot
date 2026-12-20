# The IFSC directory

`IFSC.json` is the release asset of [razorpay/ifsc](https://github.com/razorpay/ifsc)
(**MIT**), taken from the release **v2.0.62** (the asset `IFSC.json` of that
release). The dataset is derived from the RBI's NEFT/RTGS IFSC lists and the
NPCI NACH member lists.

It is **bundled with the product on purpose**: a payroll run must not depend
on a download, and a payroll that cannot validate an IFSC because a website is
down is a payroll that cannot pay. Nothing here is fetched at run time.

## The format

The release file is compact:

```json
{ "HDFC": [1, 2, 3, "...", "0000SC"], "SBIN": [...] }
```

* the key is the four-letter bank code;
* a number is the branch part, zero-padded to six characters (`1` means
  `000001`);
* a string is a branch part that is not a plain number (`0000SC`);
* the full IFSC is the bank, a zero and the branch: `HDFC` + `0` + `001234`
  is `HDFC0001234`.

At this release the file holds **260 banks and 183,214 branches**.

## Refreshing it

Download the release asset again and keep the same shape:

```powershell
gh release download v2.0.62 --repo razorpay/ifsc --pattern IFSC.json --dir apps/api/src/common/data
```

Bump `IFSC_DIRECTORY_SOURCE` in `apps/api/src/common/ifsc.ts` to the new
version, and the test that pins the size of the directory will tell you what
changed.

## What it is used for

`apps/api/src/common/ifsc.ts` checks an IFSC against this directory before a
bank account is stored and before a salary file is built. An IFSC that merely
looks like one is accepted by the regex; one that names no branch would be
rejected by the bank after the payroll is locked.

## Licence

MIT - see the upstream repository. The MIT licence text of the upstream
project applies to this data file.
