# 압구정 날씨 · 오늘 뭐 입지?

수업에서 만든 날씨앱을 업그레이드한 휴대폰용 웹앱이에요.

**배포 주소: https://q6-weather-share-sepia.vercel.app**

## 스크린샷

| 휴대폰 화면 | API 키 노출 확인 |
|---|---|
| <img src="screenshots/휴대폰_화면.jpg" alt="휴대폰에서 연 압구정 날씨앱. 맑음 강아지 캐릭터, 4도, 최고 5도 최저 -2도" width="280"> | <img src="screenshots/API키_확인.png" alt="배포된 주소의 페이지 소스와 네트워크 기록에 날씨 API 키가 보이지 않는다는 확인 결과" width="420"> |

- **휴대폰 화면:** 배포 주소를 휴대폰 브라우저로 연 모습 (2026-12-24 오후 7:31 기준)
- **API 키 노출 확인:** 배포된 페이지 소스와 네트워크 기록, 브라우저 저장소에 날씨 API 키가 없는지 확인한 결과

## 기능

- **동네 날씨:** 압구정의 지금 기온·날씨·체감온도와 오늘 최고·최저 기온
- **「오늘 뭐 입지?」:** `내옷장.md`의 「기온별로 입을 옷」 표를 읽고 지금 기온에 맞는 옷을 한 줄로 추천
- **우산:** 앞으로 12시간 안에 비·눈 예보가 있거나 강수확률이 40% 이상이면 우산을 챙기라고 알려 줌
- **날씨 캐릭터:** 지금 날씨에 맞춰 `images/`의 강아지 캐릭터 그림(맑음·비·눈)을 보여 줌. 흐림·안개일 때는 맑음 그림

## 파일

| 파일 | 하는 일 |
|---|---|
| `index.html` | 화면 (React + Tailwind, 휴대폰 화면에 맞춤) |
| `server.js` | Express 서버. 날씨를 받아 오고 옷·우산을 정해서 `/api/today`로 보내 줌 |
| `내옷장.md` | 기온별로 입을 옷 표 (서버가 읽음) |
| `images/` | 날씨 캐릭터 그림 3장 (`sunny.jpg`, `rain.jpg`, `snow.jpg`) |
| `screenshots/` | README용 스크린샷 (배포에는 안 들어감) |
| `vercel.json` | Vercel 배포 설정 |

## 날씨 API 키

- OpenWeather API 키는 **서버에서 환경변수 `OPENWEATHER_API_KEY`로만** 써요. 화면 코드(`index.html`)에는 없어요.
- 로컬에서는 `.env` 파일에, Vercel에서는 프로젝트 환경변수에 넣어요. `.env`는 GitHub와 Vercel에 올리지 않아요.
- 오늘 최고·최저 기온은 키가 필요 없는 무료 API(Open-Meteo)에서 받아요.

## 내 컴퓨터에서 실행하기

이 폴더에 `.env` 파일을 만들고 `OPENWEATHER_API_KEY=내키`를 적은 다음:

```bash
npm install
npm start
```

브라우저에서 http://localhost:3000 을 열어요.

## 다시 배포하기

`내옷장.md`나 코드를 고친 뒤에는 다시 배포해야 사이트에 반영돼요.

```bash
npx vercel deploy --prod
```
