<<<<<<< HEAD:src/aictl/dashboard/dist/assets/present-DG8bfkTh.js
<<<<<<<< HEAD:src/aictl/dashboard/dist/assets/present-D2T3Ts-P.js
import{I as e,N as t}from"./format-I070LaS0.js";import{r as n}from"./model-COQ92udF.js";function r(r,i){let a=n(r,i),o=r.metadata(i.datapoint??i.path),s=o?.format===`datetime`||a.unit===`epoch_s`||!o?.format&&i.format===`timestamp`,c=i.format===`path`,l=s?e=>typeof e==`number`?t(e*(i.scale??1)):String(e):c?t=>typeof t==`string`?e(t,2):a.format(t):a.format;return{...a,format:l,path:c,describe:o?.description}}export{r as t};
========
import{I as e,N as t}from"./format-DTLs0jh_.js";import{r as n}from"./model-mPDJv1hy.js";function r(r,i){let a=n(r,i),o=r.metadata(i.datapoint??i.path),s=o?.format===`datetime`||a.unit===`epoch_s`||!o?.format&&i.format===`timestamp`,c=i.format===`path`,l=s?e=>typeof e==`number`?t(e*(i.scale??1)):String(e):c?t=>typeof t==`string`?e(t,2):a.format(t):a.format;return{...a,format:l,path:c,describe:o?.description}}export{r as t};
>>>>>>>> bdb7b8f52 (Count a session's whole figures in its drawer: tests, context, runs, tool times and outputs):src/aictl/dashboard/dist/assets/present-DG8bfkTh.js
=======
import{I as e,N as t}from"./format-DTLs0jh_.js";import{r as n}from"./model-C73X3sDC.js";function r(r,i){let a=n(r,i),o=r.metadata(i.datapoint??i.path),s=o?.format===`datetime`||a.unit===`epoch_s`||!o?.format&&i.format===`timestamp`,c=i.format===`path`,l=s?e=>typeof e==`number`?t(e*(i.scale??1)):String(e):c?t=>typeof t==`string`?e(t,2):a.format(t):a.format;return{...a,format:l,path:c,describe:o?.description}}export{r as t};
>>>>>>> c323b89c2 (Count convergence's commits from the recorded commits, and plan its view without toscalar):src/aictl/dashboard/dist/assets/present-CSWJHzxv.js
