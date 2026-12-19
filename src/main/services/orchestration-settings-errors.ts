export class GlobalHelperCapChangedError extends Error {
  constructor() {
    super('global_helper_cap_changed');
    this.name = 'GlobalHelperCapChangedError';
  }
}
