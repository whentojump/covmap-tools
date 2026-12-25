#ifndef CMDLINE_SWITCH
# define OP(a, b) ((a) && (b))
#else
# define OP(a, b) ((a) || (b))
#endif

int foo(int a, int b, int c) {
    if (OP(a, b) || c) {
        return a;
    }
#if 0
    b--;
#else
    b++;
#endif
    return b;
}

int bar(int x, int y, int z) {
    return foo(x && y, y, z);
}
