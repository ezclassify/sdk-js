# Changelog

All notable changes to `@ezclassify/rest-client` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-rc.0]

`@ezclassify/rest-client` is the TypeScript client for an EzClassify REST
deployment. It gives typed access to the scheme, guide, access and
composed-context operations. It ships no engine: the server makes every marking
and access decision.

- Pass assertions on unchanged. Every assertion in the result for a marking that
  was not valid, or was not read completely, carries `refused: true`.
  `access.check`, `render` and `collectNotices` throw `INVALID_INPUT` when given
  one.
- To show an unfinished marking, call `process` with an `outputFormat` and show
  `rendered` beside `valid`.
- Explanations of a combined marking list in `leftOut` the concepts that were left
  out of the result.
- Format views list in `phrases` the values a format writes together under a name
  or written form of their own, with the text it writes.

## [1.0.0]

The first official release. A typed HTTP client for a running EzClassify REST
deployment, covering the scheme, guide, access, and composed-context operations,
including recording a person's decision on a guide finding. It ships no
engine: every classification answer comes from the server.
