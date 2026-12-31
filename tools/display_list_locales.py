"""CLDR inheritance for the DisplayNames and ListFormat table generators."""
import re
import xml.etree.ElementTree as ET


def parents(archive):
    data = ET.fromstring(archive.read("common/supplemental/supplementalData.xml"))
    for group in data.findall("parentLocales"):
        if not group.get("component"):
            for edge in group.findall("parentLocale"):
                for name in edge.get("locales").split():
                    yield name, edge.get("parent")

    # pack_intl_values also exposes language-region for language-script-region.
    # Select the likely script when more than one script exists in that region.
    likely = {row.get("from"): row.get("to").split("_")[1] for row in
              ET.fromstring(archive.read("common/supplemental/likelySubtags.xml")).findall(".//likelySubtag")}
    locales = {path.split("/")[-1][:-4] for path in archive.namelist()
               if path.startswith("common/main/") and path.endswith(".xml")}
    targets = {}
    for name in sorted(locales):
        if re.fullmatch(r"[a-z]+_[A-Z][a-z]{3}_(?:[A-Z]{2}|[0-9]{3})", name):
            language, script, region = name.split("_")
            alias = language + "_" + region
            if alias not in locales and (alias not in targets or likely.get(alias, likely.get(language)) == script):
                targets[alias] = name
    yield from targets.items()
