/**
 * calibration-parse.js — parse a calibration file (sleap-io / anipose TOML, or
 * LUCID's JSON) into `Camera`s. Moved unchanged from import-export/file-io.js,
 * which re-exports both parsers, so the command-line LUCID (cli/track.mjs)
 * reads a calibration with the app's own parser. DOM-free.
 *
 * Depends on: pose/pose-data.js
 */
import { Camera } from '../pose/pose-data.js?v=951210282eee';

/**
 * Parse a sleap-io format TOML calibration string into Camera objects.
 *
 * TOML format (per camera section):
 *   [cam_N]
 *   name = "back"
 *   size = [ 1280, 1024,]
 *   matrix = [ [ fx, 0.0, cx,], [ 0.0, fy, cy,], [ 0.0, 0.0, 1.0,],]
 *   distortions = [ k1, k2, p1, p2, k3,]
 *   rotation = [ rx, ry, rz,]
 *   translation = [ tx, ty, tz,]
 *
 * @param {string} text - TOML file content
 * @returns {Camera[]} Array of Camera objects
 */
export function parseCalibrationTOML(text) {
    const cameras = [];

    // Split into sections by [section_name] headers
    // Match lines like [cam_0], [cam_1], [metadata], etc. TOML also allows
    // indentation, spaces inside the brackets and a comment after the header
    const sectionRegex = /^[ \t]*\[([^\[\]\n]+)\][ \t]*(?:#[^\n]*)?\r?$/gm;
    const sections = [];
    let match;
    while ((match = sectionRegex.exec(text)) !== null) {
        sections.push({ name: match[1].trim(), start: match.index + match[0].length });
    }

    for (let i = 0; i < sections.length; i++) {
        const section = sections[i];
        // Skip non-camera sections (e.g. [metadata])
        if (!section.name.startsWith('cam_')) continue;

        const end = i + 1 < sections.length ? sections[i + 1].start : text.length;
        const body = text.substring(section.start, end);

        // Parse key-value pairs from the section body
        const props = parseTOMLSection(body);

        // A field the file leaves out keeps its default; one it holds must be
        // numbers of the right shape (a truncated file ends mid-array)
        checkCalibrationFields(props, section.name);
        const name = props.name || section.name;
        const size = props.size || [640, 480];
        const matrix = props.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        const dist = props.distortions || [0, 0, 0, 0, 0];
        const rvec = props.rotation || [0, 0, 0];
        const tvec = props.translation || [0, 0, 0];

        cameras.push(new Camera(name, matrix, dist, rvec, tvec, size));
    }

    return cameras;
}

const isNumberRow = (v, n) => Array.isArray(v) && (n === undefined || v.length === n)
    && v.every(x => typeof x === 'number' && Number.isFinite(x));
const isMatrix3 = v => Array.isArray(v) && v.length === 3 && v.every(r => isNumberRow(r, 3));

/** Throw, naming the section and field, on a camera field present but not numbers of its shape. */
function checkCalibrationFields(props, sectionName) {
    const rules = {
        size: [v => isNumberRow(v, 2), '2 numbers'],
        matrix: [isMatrix3, 'a 3x3 matrix of numbers'],
        distortions: [v => isNumberRow(v), 'an array of numbers'],
        rotation: [v => isNumberRow(v, 3) || isMatrix3(v), '3 numbers or a 3x3 matrix'],
        translation: [v => isNumberRow(v, 3), '3 numbers'],
    };
    for (const [key, [ok, want]] of Object.entries(rules)) {
        if (!(key in props) || ok(props[key])) continue;
        const shown = String(JSON.stringify(props[key])).replace(/(\\u0000)+/g, '…').slice(0, 60);
        throw new Error(`Calibration [${sectionName}] ${key} is not ${want} (reads ${shown}); is the file complete?`);
    }
}

/**
 * Parse key-value pairs from a TOML section body.
 * Handles strings, arrays, and nested arrays with trailing commas.
 *
 * @param {string} body - Section text (lines after [section_name])
 * @returns {Object} Key-value map
 */
function parseTOMLSection(body) {
    const result = {};
    const lines = body.split('\n');

    for (let i = 0; i < lines.length; i++) {
        const line = stripTOMLComment(lines[i]).trim();
        if (!line || line.startsWith('[')) continue;

        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;

        const key = line.substring(0, eqIdx).trim();
        let value = line.substring(eqIdx + 1).trim();

        // A multi-line array (as tomli_w writes long rows) continues on the
        // following lines until its brackets balance
        while (value.startsWith('[') && bracketDepth(value) > 0 && i + 1 < lines.length) {
            value += ' ' + stripTOMLComment(lines[++i]).trim();
        }

        // A "basic" string takes TOML's escapes (Python's `toml` writes `\\` and `\"`);
        // a 'literal' string takes none
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
            result[key] = unescapeTOMLBasicString(value.slice(1, -1));
            continue;
        }
        if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
            result[key] = value.slice(1, -1);
            continue;
        }

        // Clean trailing commas inside arrays (TOML allows them, JSON doesn't)
        // Replace ",]" with "]" and ", ]" with "]"
        value = value.replace(/,\s*\]/g, ']');

        // Try to parse as JSON (arrays, numbers, booleans)
        try {
            result[key] = JSON.parse(value);
        } catch (e) {
            // Store as string if can't parse
            result[key] = value;
        }
    }

    return result;
}

/** A TOML line without its `# comment`; a '#' inside a "basic" or 'literal' string stays. */
function stripTOMLComment(line) {
    let quote = null;
    for (let k = 0; k < line.length; k++) {
        const ch = line[k];
        if (quote) {
            if (ch === '\\' && quote === '"') k++;
            else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '#') return line.substring(0, k);
    }
    return line;
}

const TOML_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

/** The text of a TOML basic string's body: `\\`, `\"`, `\n`, `\uXXXX`, `\UXXXXXXXX`, ... decoded; an escape TOML doesn't define stays as written. */
function unescapeTOMLBasicString(body) {
    return body.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(.))/g, (whole, u4, u8, x2, ch) => {
        const hex = u4 || u8 || x2;
        if (hex) {
            const cp = parseInt(hex, 16);
            return cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) ? String.fromCodePoint(cp) : whole;
        }
        return Object.prototype.hasOwnProperty.call(TOML_ESCAPES, ch) ? TOML_ESCAPES[ch] : whole;
    });
}

/** `text` as a TOML basic string, quotes included: `\\`, `\"` and control characters escaped, all else as is. */
export function quoteTOMLString(text) {
    return '"' + String(text).replace(/[\\"\u0000-\u001f\u007f]/g, ch => {
        switch (ch) {
            case '\\': return '\\\\';
            case '"': return '\\"';
            case '\b': return '\\b';
            case '\t': return '\\t';
            case '\n': return '\\n';
            case '\f': return '\\f';
            case '\r': return '\\r';
            default: return '\\u' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
        }
    }) + '"';
}

/** Open '[' minus closing ']' in a TOML value, ignoring brackets inside strings. */
function bracketDepth(text) {
    let depth = 0, inString = false;
    for (let k = 0; k < text.length; k++) {
        const ch = text[k];
        if (inString) {
            if (ch === '\\') k++;
            else if (ch === '"') inString = false;
        } else if (ch === '"') inString = true;
        else if (ch === '[') depth++;
        else if (ch === ']') depth--;
    }
    return depth;
}

// ============================================
// JSON calibration parser
// ============================================

/**
 * Parse a JSON calibration object into Camera objects.
 *
 * Expected format:
 *   { "cameras": [
 *       { "name": "back", "size": [w,h], "matrix": [[...]], "dist": [...],
 *         "rvec": [...], "tvec": [...] },
 *       ...
 *   ]}
 *
 * Or the export format from mv-gui:
 *   { "cameras": [
 *       { "name": "...", "matrix": [[...]], "dist": [...],
 *         "rvec": [...], "tvec": [...], "size": [...] },
 *       ...
 *   ]}
 *
 * @param {string} text - JSON file content
 * @returns {Camera[]} Array of Camera objects
 */
export function parseCalibrationJSON(text) {
    const data = JSON.parse(text);
    const cameras = [];

    const camArray = (data && data.cameras) || data;
    if (!Array.isArray(camArray)) {
        throw new Error('JSON calibration must contain a "cameras" array or be an array');
    }

    // Each element must be a camera: an object with at least one calibration
    // key. Anything else (a camera name, a number, another tool's K/R/t keys)
    // would otherwise default to an identity camera at the world origin.
    const CALIB_KEYS = ['matrix', 'dist', 'distortions', 'rvec', 'rotation', 'tvec', 'translation'];
    for (let i = 0; i < camArray.length; i++) {
        const c = camArray[i];
        if (c === null || typeof c !== 'object' || Array.isArray(c)) {
            throw new Error('JSON calibration: camera ' + i + ' is not a camera object (got '
                + JSON.stringify(c) + ')');
        }
        if (!CALIB_KEYS.some(function (k) { return c[k] != null; })) {
            throw new Error('JSON calibration: camera ' + i
                + (c.name ? ' ("' + c.name + '")' : '')
                + ' has none of ' + CALIB_KEYS.join(', '));
        }
    }

    for (let i = 0; i < camArray.length; i++) {
        const c = camArray[i];
        const name = c.name || ('cam_' + i);
        const matrix = c.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        const dist = c.dist || c.distortions || [0, 0, 0, 0, 0];
        const rvec = c.rvec || c.rotation || [0, 0, 0];
        const tvec = c.tvec || c.translation || [0, 0, 0];
        const size = c.size || [640, 480];

        cameras.push(new Camera(name, matrix, dist, rvec, tvec, size));
    }

    return cameras;
}
