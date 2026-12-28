# Changelog

All notable changes to `@ezclassify/rest-client` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-rc.1]

Release candidate of `@ezclassify/rest-client`, the typed HTTP client for an
EzClassify REST deployment.

- Every assertion in the result for a marking that was not valid, or was not read
  completely, carries `refused: true`. Pass assertions on unchanged so the mark
  stays with them. `access.check`, `render` and `collectNotices` throw
  `INVALID_INPUT` when given one.
- To show an unfinished marking, call `process` with an `outputFormat` and show
  `rendered` beside `valid`.
- Explanations of a combined marking list in `leftOut` the concepts that were left
  out of the result.
- Format views list in `phrases` the values a format writes together under a name
  or written form of their own, with the text it writes.

## [1.0.0-rc.0]

First release candidate of `@ezclassify/rest-client`. The TypeScript client
provides typed access to scheme, guide, access, and composed-context operations
on an EzClassify REST deployment.

## [1.0.0]

The first public release. A typed HTTP client for a running EzClassify REST
deployment, covering the scheme, guide, access, and composed-context operations,
including recording a person's decision on a guide finding. It ships no
engine: every classification answer comes from the server.
