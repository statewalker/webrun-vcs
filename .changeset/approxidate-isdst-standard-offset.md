---
"@statewalker/vcs-utils": minor
---

approxidate's `tm_isdst` no longer takes a one-way change of a zone's standard offset (America/Caracas, 2016-05-01) for summer time, so dates written in such zones read as native git reads them; `mktime` searches for the asked `tm_isdst` as glibc does, and fails as glibc does in the half hour Caracas skipped. New export: `localTimeIsDst(seconds)`.
