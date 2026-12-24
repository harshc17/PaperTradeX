const { inflateRawSync } = require('node:zlib');

// Read the CSV from the exchange's single-day ZIP without extracting files.
function readCsv(zip) {
    const max = 64 * 1024 * 1024;
    let end = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) { end = i; break; }
    }
    if (end < 0) throw new Error('Invalid archive');
    let offset = zip.readUInt32LE(end + 16);
    const entries = zip.readUInt16LE(end + 10);
    for (let n = 0; n < entries; n++) {
        if (offset + 46 > end || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid archive directory');
        const flags = zip.readUInt16LE(offset + 8), method = zip.readUInt16LE(offset + 10);
        const compressed = zip.readUInt32LE(offset + 20), size = zip.readUInt32LE(offset + 24);
        const nameLength = zip.readUInt16LE(offset + 28), extra = zip.readUInt16LE(offset + 30), comment = zip.readUInt16LE(offset + 32);
        const local = zip.readUInt32LE(offset + 42);
        const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
        if (/^BhavCopy_NSE_CM_.*\.csv$/i.test(name)) {
            if ((flags & 1) || size > max || local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error('Invalid archive entry');
            const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
            if (start + compressed > zip.length) throw new Error('Incomplete archive');
            const bytes = zip.subarray(start, start + compressed);
            const csv = method === 0 ? bytes : method === 8 ? inflateRawSync(bytes, { maxOutputLength: max }) : null;
            if (!csv || csv.length !== size) throw new Error('Unsupported archive entry');
            return csv.toString('utf8');
        }
        offset += 46 + nameLength + extra + comment;
    }
    throw new Error('Cash CSV missing');
}

async function download(session) {
    const date = session.replace(/-/g, '');
    const url = `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${date}_F_0000.csv.zip`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok || !response.body) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 24 * 1024 * 1024) throw new Error('Archive too large');
        chunks.push(Buffer.from(chunk));
    }
    return { csv: readCsv(Buffer.concat(chunks)), url };
}

module.exports = { download, readCsv };
