import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'

class UserdataTypeExtension extends TypeExtension<any> {
    public constructor(state: LuaState) {
        super(state, 'js_userdata')
        this.deferMetatable(() => ({}))
    }

    public push(thread: Thread, target: unknown): void {
        this.pushReference(thread, target)
    }
}

export default function createTypeExtension(state: LuaState): UserdataTypeExtension {
    return new UserdataTypeExtension(state)
}
export type { UserdataTypeExtension }
