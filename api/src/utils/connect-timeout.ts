import net from "node:net";

/**
 * Node gives each address of a host 250 ms. A thread that is busy longer than
 * that finds the timer expired before it can see that the connection was made,
 * and the IPv6 addresses it tries next do not exist in most containers. The
 * default belongs to the thread, so every thread that goes online imports this.
 */
net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
