"""Verify one browser-downloaded infrastructure-only ZIP without extracting it."""

import hashlib
import json
from pathlib import Path
import sys
from zipfile import ZipFile

MANIFEST = "cloudmarkup/cloudmarkup.manifest.json"
TEMPLATE = "infrastructure/template.json"
MAX_BYTES = 64 * 1024 * 1024


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def require(condition):
    if not condition:
        raise ValueError("ZIP, manifest or worker metadata disagrees.")


def inventory(entries):
    result = {entry["path"]: (entry["sizeBytes"], entry["checksum"]) for entry in entries}
    require(len(result) == len(entries))
    return result


def verify(directory):
    archive = directory / "download.zip"
    artifact = json.loads((directory / "artifact.json").read_bytes())
    size = archive.stat().st_size
    require(0 < size <= MAX_BYTES and size == artifact["sizeBytes"])
    checksum = digest(archive.read_bytes())
    require(checksum == artifact["digest"])
    with ZipFile(archive) as bundle:
        entries = bundle.infolist()
        names = {entry.filename for entry in entries}
        require(0 < len(entries) == len(names) == artifact["fileCount"] <= 2048)
        require(sum(entry.file_size for entry in entries) <= MAX_BYTES)
        require(all(not entry.is_dir() for entry in entries))
        manifest_bytes = bundle.read(MANIFEST)
        manifest_checksum = digest(manifest_bytes)
        require(manifest_checksum == artifact["manifestDigest"])
        manifest = json.loads(manifest_bytes)
        require(manifest["kind"] == "cloudmarkup.solution-export-manifest")
        require(manifest["contractVersion"] == 1)
        require(manifest["target"]["kind"] == "cloudformation")
        require(manifest["application"] is None)
        require(manifest["solutionRevision"]["id"] == artifact["solutionRevisionId"])
        files = inventory(manifest["files"] + (manifest.get("repositoryWorkflows") or {}).get("files", []))
        require(MANIFEST not in files)
        files[MANIFEST] = (len(manifest_bytes), manifest_checksum)
        require(names == files.keys() and files == inventory(artifact["files"]))
        for name, (expected_size, expected_digest) in files.items():
            data = bundle.read(name)
            require(len(data) == expected_size and digest(data) == expected_digest)
        template = json.loads(bundle.read(TEMPLATE))
        require(any(resource["Type"] == "AWS::SQS::Queue" for resource in template["Resources"].values()))
    return {
        "sizeBytes": size,
        "archiveSha256": checksum,
        "manifestSha256": manifest_checksum,
        "fileCount": len(files),
        "solutionRevisionId": artifact["solutionRevisionId"],
    }


if __name__ == "__main__":
    try:
        print(json.dumps(verify(Path(sys.argv[1]))))
    except Exception:
        sys.exit("Standalone ZIP verification failed.")
