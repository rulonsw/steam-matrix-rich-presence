export interface ShutdownLogger {
    log: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
}

export interface ShutdownTargets {
    stopPolling?: () => void;
    closeServer?: () => Promise<void>;
    flushOutbox?: () => Promise<unknown>;
    stopClient?: () => void;
    closeStore?: () => void;
    exit: (code: number) => void;
    logger?: ShutdownLogger;
    graceMs?: number;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function runWithTimeout(task: () => Promise<unknown> | undefined, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            Promise.resolve().then(task),
            new Promise<void>(resolve => {
                timer = setTimeout(resolve, ms);
            })
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/**
 * Builds the SIGINT/SIGTERM handler. It stops polling, closes the HTTP server
 * and flushes the outbox (each bounded by graceMs), then stops the Matrix
 * client and closes the state database. A second signal during shutdown forces
 * an immediate exit.
 */
export function createShutdownHandler(targets: ShutdownTargets): (signal: string) => Promise<void> {
    const logger = targets.logger ?? console;
    const graceMs = targets.graceMs ?? 5000;
    let shuttingDown = false;
    let forced = false;

    return async (signal: string): Promise<void> => {
        if (shuttingDown) {
            forced = true;
            logger.error(`Received ${signal} again; forcing exit.`);
            targets.exit(1);
            return;
        }
        shuttingDown = true;
        logger.log(`Received ${signal}; shutting down gracefully...`);

        try {
            targets.stopPolling?.();
        } catch (e) {
            logger.error("Failed to stop poller:", errorMessage(e));
        }

        try {
            await runWithTimeout(() => targets.closeServer?.(), graceMs);
        } catch (e) {
            logger.error("Failed to close HTTP server:", errorMessage(e));
        }

        try {
            await runWithTimeout(
                () => Promise.resolve()
                    .then(() => targets.flushOutbox?.())
                    .catch(e => {
                        logger.error("Failed to flush outbox during shutdown:", errorMessage(e));
                    }),
                graceMs
            );
        } catch (e) {
            logger.error("Failed to flush outbox during shutdown:", errorMessage(e));
        }

        try {
            targets.stopClient?.();
        } catch (e) {
            logger.error("Failed to stop Matrix client:", errorMessage(e));
        }

        try {
            targets.closeStore?.();
        } catch (e) {
            logger.error("Failed to close state database:", errorMessage(e));
        }

        if (!forced) {
            targets.exit(0);
        }
    };
}
