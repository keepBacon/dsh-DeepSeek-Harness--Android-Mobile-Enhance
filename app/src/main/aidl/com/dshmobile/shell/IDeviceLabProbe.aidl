package com.dshmobile.shell;

// No parameters, file handles or commands cross the privileged boundary.
interface IDeviceLabProbe {
    String sample() = 1;
    void destroy() = 16777114;
}
