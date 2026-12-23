import type { FieldChange } from "./field-changes.js";
import type { FileChanges } from "./pack-changes.js";
import type { Changes, PackReport } from "./pack-report.js";

/** A longer value is cut here; `--json` has all of it. */
const MAX_VALUE_LENGTH = 80;

/** The report as text for people. */
export function formatReport(report: PackReport): string {
    const { pack, comparedWith, changes, violations, notChecked, boots } = report;
    const title = pack ? `${pack.packId} ${pack.version}` : "Not a valid pack";
    const than = comparedWith
        ? `, compared with ${comparedWith.version} ` +
          (comparedWith.source === "database" ? "(active in the database)" : "(the previous pack)")
        : "";

    return [
        `${title}${than}`,
        ...(changes ? ["", ...changeLines(changes)] : []),
        "",
        "Not checked:",
        ...notChecked.map((line) => `  ${line}`),
        "",
        ...(boots
            ? ["OK: a server would boot with this pack."]
            : [
                  "REFUSED: a server would not boot with this pack.",
                  ...violations.flatMap(({ code, message }) =>
                      indent(message.startsWith(code) ? message : `${code}: ${message}`)
                  ),
              ]),
        "",
    ].join("\n");
}

function changeLines({ paths, files, minClientVersion }: Changes): Array<string> {
    const pathLines = [
        ...idLine("added", paths.added),
        ...idLine("removed", paths.removed),
        ...idLine("changed", paths.changed),
    ];
    if (pathLines.length === 0) {
        return ["No changes."];
    }

    return [
        "Files:",
        ...pathLines,
        ...files.flatMap(fileLines),
        ...(minClientVersion && minClientVersion.length > 0
            ? [
                  "minClientVersion:",
                  ...minClientVersion.map(
                      ({ platform, before, after }) =>
                          `  ${platform} ${before ?? "(none)"} → ${after ?? "(none)"}`
                  ),
              ]
            : []),
    ];
}

function fileLines({
    file,
    added,
    removed,
    retired,
    restored,
    changed,
    settings,
}: FileChanges): Array<string> {
    return [
        `${file}:`,
        ...idLine("added", added),
        ...idLine("removed", removed),
        ...idLine("retired", retired),
        ...idLine("live again", restored),
        ...idLine("changed", changed?.map(({ id }) => id) ?? []),
        ...[...(changed?.flatMap(({ fields }) => fields) ?? []), ...(settings ?? [])].map(
            (field) => `    ${fieldLine(field)}`
        ),
    ];
}

function idLine(what: string, ids: ReadonlyArray<string>): Array<string> {
    return ids.length > 0 ? [`  ${what}: ${ids.join(", ")}`] : [];
}

function fieldLine(change: FieldChange): string {
    return `${change.path} ${valueText(change.before)} → ${valueText(change.after)}`;
}

function valueText(value: unknown): string {
    if (value === undefined) {
        return "(none)";
    }

    const text = JSON.stringify(value);
    return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
}

function indent(text: string): Array<string> {
    return text.split("\n").map((line) => `  ${line}`);
}
