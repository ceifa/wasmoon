/**
 * Several values returned from one JS function, pushed as several Lua values rather than as a
 * single table.
 *
 * ```js
 * state.set('divide', (a, b) => MultiReturn.of(Math.floor(a / b), a % b))
 * ```
 */
export default class MultiReturn<T = any> extends Array<T> {
    // Nominal marker: a plain array is pushed as one table, so the type must not accept one.
    // Declared, so nothing is added to instances.
    declare protected readonly multiReturn: undefined

    // Retyped only: the inherited `Array.of` already constructs through `this`.
    declare public static of: <T>(...items: T[]) => MultiReturn<T>
}
