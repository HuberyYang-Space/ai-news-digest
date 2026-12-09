import { receiveExchange } from '../src/data/exchange-server'
import { serverLayout } from '../src/data/server-layout'

await receiveExchange(serverLayout())
