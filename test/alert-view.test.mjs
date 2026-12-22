import test from 'node:test';
import assert from 'node:assert/strict';
import {alertView} from '../dist/alert-view.js';

test('Railway places the threshold first and moves only its trusted URL to a button',()=>{
 const url='https://railway.com/project/abc/observability?environmentId=def';
 const v=alertView(['🚨 Railway · gym_support · <admin>&','production','22.12.2026, 21:40:41 МСК','Исходящий трафик · превышен порог 0,01 ГБ.',url].join('\n'));
 assert.equal(v.text,'<b>🚨 Исходящий трафик выше 0,01 ГБ</b>\n\ngym_support · &lt;admin&gt;&amp;\n<b>PROD</b>  ·  22.12 · 21:40 МСК');
 assert.equal(v.options.reply_markup.inline_keyboard[0][0].url,url);
});
test('test alert cannot be mistaken for an attack and keeps its environment',()=>{
 const v=alertView('🧪 ТЕСТ · Проверка уведомлений, атаки нет\nONROTER · api\n🧪 ТЕСТОВЫЙ СТЕНД · dev\n22.12.2026, 21:42:11 МСК\nЗа интервал до 60 с: запросов 100, источников 10, отказов 0.');
 assert.match(v.text,/Атаки нет/); assert.match(v.text,/Тестовый стенд · dev/); assert.match(v.text,/<b>100<\/b>/); assert.ok(!v.options.reply_markup);
});
test('Sentry keeps the explanation and escapes markup',()=>{
 const v=alertView('🚨 Sentry · ERROR\n<name>\nСервис недоступен\nhttps://ludenlabs.sentry.io/issues/123/');
 assert.match(v.text,/&lt;name&gt;\nСервис/);assert.equal(v.options.reply_markup.inline_keyboard[0][0].text,'Открыть в Sentry');
 assert.ok(!alertView('Alert\nhttps://railway.com.example.org/project/x').options.reply_markup);
});
