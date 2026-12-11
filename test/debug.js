import { getState } from './utils.js'

// Scratch file for debugging in VS Code.
const state = await getState()
state.set('potato', {
    test: true,
    hello: ['world'],
})
state.get('potato')
state.doStringSync('print(potato.hello[1])')
