"""Compare a single environment entry from the local QA gateway to its expected policy path."""
import ctypes
import os
import struct
import sys


def matches(pid, expected):
    libc = ctypes.CDLL(None, use_errno=True)
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    length = ctypes.c_size_t()
    if libc.sysctl(mib, 3, None, ctypes.byref(length), None, 0) != 0:
        raise OSError(ctypes.get_errno(), 'sysctl size')
    buf = ctypes.create_string_buffer(length.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(length), None, 0) != 0:
        raise OSError(ctypes.get_errno(), 'sysctl args')
    data = memoryview(buf).cast('B')[:length.value].tobytes()
    argc = struct.unpack_from('=i', data)[0]
    position = data.index(0, 4) + 1
    while position < len(data) and data[position] == 0:
        position += 1
    for _ in range(argc):
        position = data.index(0, position) + 1
    prefix = b'HERMES_MANAGED_DIR='
    while position < len(data) and data[position]:
        end = data.index(0, position)
        if data.startswith(prefix, position):
            return os.path.realpath(os.fsdecode(data[position+len(prefix):end])) == os.path.realpath(expected)
        position = end + 1
    return False


if __name__ == '__main__':
    if not matches(int(sys.argv[1]), sys.argv[2]):
        sys.exit('Gateway com política diferente da esperada')
