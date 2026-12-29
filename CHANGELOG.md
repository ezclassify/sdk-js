# Changelog

All notable changes to `@ezclassify/rest-client` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-rc.0]

`@ezclassify/rest-client` is the JavaScript and TypeScript client for the
EzClassify REST API. It runs in Node.js 22 and 24 and in browsers.

With it an application can validate a marking, combine several markings into
one, scan text with a guide, translate between schemes, and check whether a
person may read marked content.

```sh
npm install @ezclassify/rest-client@1.0.0-rc.0
```

To try it, start the Developer Runtime. It needs no license file and serves
built-in sample rules:

```sh
docker run --rm -p 127.0.0.1:3000:8080 ghcr.io/ezclassify/dev:1.0.0-rc.0
```

Documentation: [Quickstart: Node & Server](https://ezclassify.com/docs/quickstart-server)

Things to know:

- The client contains no engine. It needs a running EzClassify Runtime.
- An access check on a marking that is not valid throws an error instead of
  returning a decision. Withhold the content when it does.

## [1.0.0]

The first official release. A typed HTTP client for a running EzClassify REST
deployment, covering the scheme, guide, access, and composed-context operations,
including recording a person's decision on a guide finding. It ships no
engine: every classification answer comes from the server.
