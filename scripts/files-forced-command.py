#!/usr/bin/env python3
"""TechTeamUp's reference file reader for the agent's host: an ssh forced command.

The app reaches files the agent made over ssh with its own key (FILES_SSH_HOST, FILES_SSH_KEY).
That key must run only this program, never a shell. In the agent user's ~/.ssh/authorized_keys:

  restrict,command="/usr/bin/python3 /opt/techteamup/files-forced-command.py /home/agent/work /home/agent/.hermes/tmp" ssh-ed25519 AAAA... techteamup-files

The arguments are the folders it may serve (its roots). It answers exactly:

  stat64 <base64 path>   "<bytes> <mime>"   (exit 0)
  get64 <base64 path>    the file's bytes   (exit 0)
  stat <path> / get <path>  the older form, the path being everything after the first space

Exit codes: 2 usage (anything else), 3 not there, 4 outside the roots, 5 not a media or document
type, or a dotfile, or not a plain file, 6 too large. Nothing is ever run through a shell: the
request is read from SSH_ORIGINAL_COMMAND and only ever used as a file name. The real path (every
link followed) must be under the real roots, so a link inside a root can't lead out of it.
Standard library only.
"""
import base64
import binascii
import os
import stat
import sys

MAX_BYTES = 200 * 1024 * 1024
MIME = {
    'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'gif': 'image/gif', 'webp': 'image/webp',
    'mp4': 'video/mp4', 'mov': 'video/quicktime', 'webm': 'video/webm', 'm4v': 'video/mp4',
    'mp3': 'audio/mpeg', 'm4a': 'audio/mp4', 'wav': 'audio/wav', 'ogg': 'audio/ogg', 'oga': 'audio/ogg',
    'pdf': 'application/pdf', 'csv': 'text/csv', 'zip': 'application/zip',
    'doc': 'application/msword', 'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel', 'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint', 'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'odt': 'application/vnd.oasis.opendocument.text', 'ods': 'application/vnd.oasis.opendocument.spreadsheet',
    'odp': 'application/vnd.oasis.opendocument.presentation', 'key': 'application/octet-stream',
    'numbers': 'application/octet-stream', 'pages': 'application/octet-stream',
}


def fail(code, why):
    sys.stderr.write(why + '\n')
    sys.exit(code)


def request():
    cmd = os.environ.get('SSH_ORIGINAL_COMMAND', '')
    verb, _, rest = cmd.partition(' ')
    if verb in ('stat64', 'get64'):
        if not rest or ' ' in rest:
            fail(2, 'usage: stat64|get64 <base64 path>')
        try:
            path = base64.b64decode(rest, validate=True).decode('utf-8')
        except (binascii.Error, UnicodeDecodeError):
            fail(2, 'usage: the path is not base64 of a UTF-8 name')
        return verb[:-2], path
    if verb in ('stat', 'get') and rest:
        return verb, rest
    fail(2, 'usage: stat64|get64 <base64 path>')


def check(path, roots):
    if not path.startswith('/') or '\0' in path or any(ord(c) < 32 for c in path):
        fail(2, 'usage: an absolute path')
    if '..' in path.split('/'):
        fail(5, '.. is not served')
    ext = path.rsplit('.', 1)[-1].lower() if '.' in os.path.basename(path) else ''
    if ext not in MIME:
        fail(5, 'not a media or document type')
    try:
        real = os.path.realpath(path, strict=True)
    except OSError:
        fail(3, 'not there')
    root = next((r for r in roots if real.startswith(r + os.sep)), None)
    if root is None:
        fail(4, 'outside the roots')
    # Below its root, no part of the path may be hidden (a root itself may be, e.g. ~/.hermes/tmp).
    for p in (real, os.path.normpath(path)):
        inside = p[len(root) + 1:] if p.startswith(root + os.sep) else os.path.basename(p)
        if any(part.startswith('.') for part in inside.split('/') if part):
            fail(5, 'dotfiles are not served')
    real_ext = real.rsplit('.', 1)[-1].lower() if '.' in os.path.basename(real) else ''
    if real_ext not in MIME:
        fail(5, 'not a media or document type')
    return real, MIME[ext]


def main():
    roots = [os.path.realpath(r) for r in sys.argv[1:] if os.path.isdir(r)]
    if not roots:
        fail(4, 'no roots: give the folders to serve as arguments')
    verb, path = request()
    real, mime = check(path, roots)
    try:
        fd = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        fail(3, 'not there')
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            fail(5, 'not a plain file')
        if st.st_size > MAX_BYTES:
            fail(6, 'too large')
        if verb == 'stat':
            sys.stdout.write(f'{st.st_size} {mime}\n')
            return
        out = sys.stdout.buffer
        left = MAX_BYTES
        while left > 0:
            chunk = f.read(min(1 << 20, left))
            if not chunk:
                break
            out.write(chunk)
            left -= len(chunk)
        out.flush()


if __name__ == '__main__':
    main()
