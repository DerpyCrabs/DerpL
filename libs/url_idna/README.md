# URL domain conversion

`domain_to_ascii` appends the non-strict [WHATWG domain to ASCII](https://url.spec.whatwg.org/#concept-domain-to-ascii) result to a caller-owned StrBuf. ASCII input is lowercased directly, including legacy ACE forms. Unicode input uses non-transitional UTS 46 with NFC, contextual joiner and bidirectional checks, without strict hyphen or DNS length checks. Empty results and forbidden domain code points fail.

`parse_domain` first percent-decodes the domain once. The caller handles bracketed IPv6, empty file hosts, opaque hosts and IPv4 serialization. Discard partial output on failure. DomainError.Invalid denotes invalid input and DomainError.Allocation denotes a storage failure.

The [tables](tables.derp) use Unicode 17.0.0 under the [Unicode license](UNICODE-LICENSE.txt). Download [UCD.zip](https://www.unicode.org/Public/17.0.0/ucd/UCD.zip) and [IdnaMappingTable.txt](https://www.unicode.org/Public/17.0.0/idna/IdnaMappingTable.txt). From the repository root run `python3 tests/effect/fixtures/url_tables.py /path/to/UCD.zip /path/to/IdnaMappingTable.txt`. The generator verifies both digests and uses only the Python standard library. Run `bin/derp test libs/url_idna` for normalization, Punycode, host escapes, invalid labels and mapping integrity.
