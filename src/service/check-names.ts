/**
 * Check-run names. A check run's name is its identity for GitHub's required checks, so it is
 * never changed for a repository that already receives it: repositories set up before the
 * product name existed (and the companion path) keep "Crashpad"; repositories set up for cloud
 * checks afterwards get the product name. See CloudCoordinator.checkNameFor.
 */
export const CHECK_NAME = "Crashpad";
export const PRODUCT_CHECK_NAME = "Crashpad — Database compatibility";
