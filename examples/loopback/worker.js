import host from './host.js'
import { connect } from './connection.mjs'

const desktop = connect(host, { lab: 'bytes', fast: true, readOnly: ['lab.echo'] })

chrome.action.onClicked.addListener(async () => {
  await chrome.action.setBadgeText({ text: '…' })
  try {
    const text = crypto.getRandomValues(new Uint8Array(49152)).toBase64()
    const reply = await desktop.call('lab.echo', { text })
    if (reply.data.text !== text) throw Error('Echo mismatch')
    await chrome.action.setBadgeText({ text: 'OK' })
  } catch (error) {
    console.error('Echo failed', error)
    await chrome.action.setBadgeText({ text: '!' })
  }
})
